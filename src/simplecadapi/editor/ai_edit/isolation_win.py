"""Win32 helpers for a fresh AppContainer profile per call and a one-process job."""
from __future__ import annotations

import ctypes as c
from ctypes import wintypes as w
from contextlib import contextmanager, ExitStack
from pathlib import Path
import os
import subprocess

P = c.c_void_p
N = c.c_size_t
D = w.DWORD
L = c.c_longlong
ref = c.byref


def _bind(dll, name, result, *args):
    f = getattr(c.WinDLL(dll, use_last_error=True), name)
    f.argtypes = args
    f.restype = result
    return f


def kernel(name, result, *args):
    return _bind("kernel32", name, result, *args)


def check(value):
    if not value:
        raise c.WinError(c.get_last_error())
    return value


class Basic(c.Structure):
    _fields_ = [("process_cpu", L), ("job_cpu", L), ("flags", D), ("min_ws", N),
                ("max_ws", N), ("active", D), ("affinity", N), ("priority", D), ("sched", D)]


class Extended(c.Structure):
    _fields_ = [("basic", Basic), ("io", L * 6), ("process_memory", N),
                ("job_memory", N), ("peak_process", N), ("peak_job", N)]


class Accounting(c.Structure):
    _fields_ = [("times", L * 4), ("faults", D), ("total", D), ("active", D), ("terminated", D)]


class ProcessMemory(c.Structure):
    _fields_ = [("cb", D), ("faults", D), ("peakWs", N), ("working", N),
                ("quota", N * 4), ("currentCommit", N), ("peakCommit", N), ("private", N)]


class Startup(c.Structure):
    _fields_ = [("cb", D), ("reserved", P), ("desktop", w.LPWSTR), ("title", P),
                ("numbers", D * 7), ("flags", D), ("show", w.WORD), ("size", w.WORD),
                ("reserved2", P), ("stdin", P), ("stdout", P), ("stderr", P), ("attrs", P)]


class Process(c.Structure):
    _fields_ = [("proc", P), ("thread", P), ("pid", D), ("tid", D)]


class Capabilities(c.Structure):
    _fields_ = [("sid", P), ("capabilities", P), ("count", D), ("reserved", D)]


close = kernel("CloseHandle", w.BOOL, P)
get_attributes = kernel("InitializeProcThreadAttributeList", w.BOOL, P, D, D, P)
update_attribute = kernel("UpdateProcThreadAttribute", w.BOOL, P, D, N, P, N, P, P)
delete_attributes = kernel("DeleteProcThreadAttributeList", None, P)
create = kernel("CreateProcessW", w.BOOL, w.LPCWSTR, w.LPWSTR, P, P, w.BOOL, D, P,
                w.LPCWSTR, P, P)
wait = kernel("WaitForSingleObject", D, P, D)
resume = kernel("ResumeThread", D, P)
exit_code = kernel("GetExitCodeProcess", w.BOOL, P, P)
create_job = kernel("CreateJobObjectW", P, P, P)
set_job = kernel("SetInformationJobObject", w.BOOL, P, D, P, D)
assign = kernel("AssignProcessToJobObject", w.BOOL, P, P)
contains = kernel("IsProcessInJob", w.BOOL, P, P, P)
query_job = kernel("QueryInformationJobObject", w.BOOL, P, D, P, D, P)
terminate_job = kernel("TerminateJobObject", w.BOOL, P, D)
terminate_process = kernel("TerminateProcess", w.BOOL, P, D)
get_times = kernel("GetProcessTimes", w.BOOL, P, P, P, P, P)
get_io = kernel("GetProcessIoCounters", w.BOOL, P, P)
get_memory = kernel("K32GetProcessMemoryInfo", w.BOOL, P, P, D)
derive = _bind("userenv", "DeriveAppContainerSidFromAppContainerName", w.HRESULT if hasattr(w, "HRESULT") else w.LONG, w.LPCWSTR, P)
free_sid = _bind("advapi32", "FreeSid", P, P)
sid_string = _bind("advapi32", "ConvertSidToStringSidW", w.BOOL, P, P)
free_local = kernel("LocalFree", P, P)
open_token = _bind("advapi32", "OpenProcessToken", w.BOOL, P, D, P)
query_token = _bind("advapi32", "GetTokenInformation", w.BOOL, P, D, P, D, P)
equal_sid = _bind("advapi32", "EqualSid", w.BOOL, P, P)


@contextmanager
def package(name):
    sid = P()
    status = derive(name, ref(sid))
    if status != 0:
        raise c.WinError(status)
    try:
        yield sid
    finally:
        free_sid(sid)


def grant(path: Path, sid, mode):
    """Grant only this package SID, only on fresh scratch or runtime directories."""
    s = w.LPWSTR()
    check(sid_string(sid, ref(s)))
    try:
        acl = f"*{s.value}:(OI)(CI)({mode})"
        subprocess.run([str(Path(os.environ["SystemRoot"]) / "System32/icacls.exe"),
                        str(path), "/grant:r", acl], check=True, capture_output=True,
                       creationflags=subprocess.CREATE_NO_WINDOW)
    finally:
        free_local(s)


def audit_token(proc, sid):
    token = P()
    check(open_token(proc, 8, ref(token)))
    try:
        def info(kind):
            buf = c.create_string_buffer(1024)
            check(query_token(token, kind, ref(buf), len(buf), ref(D())))
            return buf
        container = D.from_buffer(info(29)).value
        capabilities = D.from_buffer(info(30)).value
        identity = info(31)
        if container != 1 or capabilities or not equal_sid(P.from_buffer(identity), sid):
            raise PermissionError("isolation_token_mismatch")
    finally:
        close(token)


@contextmanager
def launch(runtime, directory, limits, sid, handles):
    """Start suspended. Until the job and identity are verified no worker code can run."""
    with ExitStack() as stack:
        job = check(create_job(None, None))
        stack.callback(close, job)
        policy = Extended()
        policy.basic.flags = 0x2000 | 0x8 | 0x200 | 0x4 | 0x400  # kill, active, memory, CPU, no dialogs
        policy.basic.active = 1
        policy.basic.job_cpu = int(limits.cpu * 10_000_000)
        policy.job_memory = limits.memory
        check(set_job(job, 9, ref(policy), c.sizeof(policy)))
        caps = Capabilities(sid, None, 0, 0)
        inherited = (P * len(handles))(*handles)
        child = D(1)
        # PROC_THREAD_ATTRIBUTE_JOB_LIST binds the job at creation time. A parent
        # crash between CreateProcess and ResumeThread must not strand a child.
        attrs = [(0x20009, caps), (0x20002, inherited), (0x2000E, child), (0x2000D, P(job))]
        size = N()
        get_attributes(None, len(attrs), 0, ref(size))
        allocation = c.create_string_buffer(size.value)
        check(get_attributes(allocation, len(attrs), 0, ref(size)))
        stack.callback(delete_attributes, allocation)
        for key, value in attrs:
            check(update_attribute(allocation, 0, key, ref(value), c.sizeof(value), None, None))
        startup = Startup(desktop="winsta0\\default", cb=c.sizeof(Startup), attrs=c.addressof(allocation), flags=0x100,
                          stdin=handles[0], stdout=handles[1], stderr=handles[2])
        process = Process()
        scratch = str(directory / "tmp")
        system = os.environ["SystemRoot"]
        env = {"PROCESSOR_ARCHITECTURE": os.environ["PROCESSOR_ARCHITECTURE"], "TMP": scratch, "TEMP": scratch, "HOME": scratch, "USERPROFILE": scratch,
               "APPDATA": scratch, "LOCALAPPDATA": scratch, "SYSTEMROOT": system, "WINDIR": system,
               "PATH": f"{runtime};{system}\\System32", "OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1"}
        block = c.create_unicode_buffer("".join(f"{k}={v}\0" for k, v in sorted(env.items())))
        python = runtime / "python.exe"
        command = subprocess.list2cmdline([str(python), "-BSI", "-X", "utf8", str(runtime / "entry.py")])
        flags = 0x8 | 0x00080000 | 0x400 | 4  # no window, extended, Unicode, suspended
        check(create(str(python), c.create_unicode_buffer(command), None, None, True,
                     flags, block, str(directory), ref(startup), ref(process)))
        stack.callback(close, process.proc)
        stack.callback(close, process.thread)
        try:
            assigned = w.BOOL()
            check(contains(process.proc, job, ref(assigned)))
            check(assigned.value)
            audit_token(process.proc, sid)
            if resume(process.thread) != 1:
                raise OSError("isolation_resume_failed")
            yield job, process
        finally:
            terminate_job(job, 1)
            if wait(process.proc, 200) != 0:
                terminate_process(process.proc, 1)
                check(wait(process.proc, 2000) == 0)


def metrics(job, proc):
    peak = Extended()
    check(query_job(job, 9, ref(peak), c.sizeof(peak), None))
    kernel_time, user_time = L(), L()
    check(get_times(proc, ref(L()), ref(L()), ref(kernel_time), ref(user_time)))
    io = (L * 6)()
    check(get_io(proc, ref(io)))
    accounting = Accounting()
    check(query_job(job, 1, ref(accounting), c.sizeof(accounting), None))
    # Windows job peak accounting can reflect a rejected reservation. Report the
    # process counters separately rather than treating the job peak as allocated.
    mem = ProcessMemory(cb=c.sizeof(ProcessMemory))
    check(get_memory(proc, ref(mem), c.sizeof(mem)))
    return {"jobProcesses": accounting.total, "active": accounting.active,
            "privateBytes": mem.private, "peakWorkingSet": mem.peakWs,
            "peakCommit": mem.peakCommit,
            "peak": peak.peak_job, "cpu": (kernel_time.value + user_time.value) / 10_000_000,
            "written": io[4]}

create_profile = _bind("userenv", "CreateAppContainerProfile", w.LONG, w.LPCWSTR, w.LPCWSTR,
                       w.LPCWSTR, P, D, P)
delete_profile = _bind("userenv", "DeleteAppContainerProfile", w.LONG, w.LPCWSTR)


def revoke(runtime, sid):
    s = w.LPWSTR()
    check(sid_string(sid, ref(s)))
    try:
        subprocess.run([str(Path(os.environ["SystemRoot"]) / "System32/icacls.exe"),
                        str(runtime), "/remove:g", "*" + s.value], check=True, capture_output=True,
                       creationflags=subprocess.CREATE_NO_WINDOW)
    finally:
        free_local(s)


@contextmanager
def box(runtime, stats, name):
    sid = P()
    hr = create_profile(name, name, name, None, 0, ref(sid))
    if hr:
        raise c.WinError(hr)
    stats["profile"] = name
    try:
        grant(runtime, sid, "RX")
        yield sid
    finally:
        try:
            revoke(runtime, sid)
            stats["revoked"] = True
        finally:
            free_sid(sid)
            hr = delete_profile(name)
            stats["deleted"] = hr == 0
            if hr:
                raise c.WinError(hr)
