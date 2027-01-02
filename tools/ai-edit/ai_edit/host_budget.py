"""Dedicated Windows editor guard. Applied once before opening any local history."""
import ctypes as c
import os
import json
from pathlib import Path

from . import isolation_win as win

_JOB = None
MIB = 1 << 20


def install():
    global _JOB
    if _JOB is not None:
        return describe()
    # Parent job includes utility processes and the more restrictive, single-process
    # child jobs. Use a rate limit, not an accumulated session time limit.
    job = win.check(win.create_job(None, None))
    policy = win.Extended()
    policy.basic.flags = 0x2000 | 0x8 | 0x100 | 0x200 | 0x400
    policy.basic.active = 8
    policy.process_memory = 3072 * MIB
    policy.job_memory = 4608 * MIB
    rate = (win.D * 2)(0x1 | 0x4, 7500)
    try:
        win.check(win.set_job(job, 9, c.byref(policy), c.sizeof(policy)))
        win.check(win.set_job(job, 15, c.byref(rate), c.sizeof(rate)))
        win.check(win.assign(job, win.P(-1)))
    except BaseException:
        win.close(job)
        raise
    # Kept alive until process exit. Closing a kill-on-close job terminates us.
    _JOB = job
    return describe()


def describe():
    policy, rate, member = win.Extended(), (win.D * 2)(), win.w.BOOL()
    win.check(win.contains(win.P(-1), _JOB, c.byref(member)))
    for kind, info in [(9, policy), (15, rate)]:
        win.check(win.query_job(_JOB, kind, c.byref(info), c.sizeof(info), None))
    if (not member.value or policy.basic.flags & 0x2708 != 0x2708
            or policy.basic.active != 8 or policy.process_memory != 3072 * MIB
            or policy.job_memory != 4608 * MIB or tuple(rate) != (5, 7500)):
        raise RuntimeError("离线服务资源限制未生效")
    return dict(pid=os.getpid(), active=policy.basic.active, job=policy.job_memory,
                process=policy.process_memory, cpuRate=rate[1], peak=policy.peak_job,
                processPeak=policy.peak_process, policy="local-editor-job-v2")


def protect():
    info = install()
    print("SCA_BUDGET", json.dumps(info), flush=True)
    if os.environ.get('SCA_LOCAL_PROBE') == '1':
        from . import isolation
        isolation.audit_local()
