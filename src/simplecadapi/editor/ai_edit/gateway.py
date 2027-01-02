"""Local preview provider and the separate, suggestion-only interpret interface."""
from contextlib import nullcontext
from contextvars import ContextVar
import json
import os
from pathlib import Path
import subprocess
import sys
import time

from .contract import decode, digest

# Keep per-attempt timestamps out of the request sent to the fixed offline CLI.
_attempt = ContextVar('offline_attempt', default=None)
_send_journal = ContextVar('offline_send_journal', default=None)


def record_authorization(folder,event):
    # One record per handoff. A server death between this write and communicate()
    # means the delivery result is unknown. Do not infer success or retry it.
    if not 1 <= event['attempt'] <= 3:
        raise Failure('invalid_attempt')
    data=dict(event,delivery='authorized_result_unknown',billing='offline_not_billable')
    with (Path(folder)/('send-%d.json'%event['attempt'])).open('xb') as stream:
        stream.write(json.dumps(data,allow_nan=False).encode())
        stream.flush()
        os.fsync(stream.fileno())


class Failure(RuntimeError):
    pass


def active(cancel):
    if cancel.is_set():
        raise Failure('cancelled')


def _send_and_wait(process, payload, cancel, deadline):
    def budget():
        active(cancel)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise Failure('timeout')
        return min(.05, remaining)

    # The editor supplies CommitSignal. Legacy standalone probes use ordinary Events.
    window = getattr(cancel, 'send_window', None)
    with window() if window else nullcontext(True) as granted:
        if not granted:
            raise Failure('cancelled')
        interval = budget()
        event = _attempt.get()
        if event is not None:
            event['sendAuthorizedNs'] = time.monotonic_ns()
            journal=_send_journal.get()
            if journal is not None:
                # No service mutex here. The cancellation guard is already held.
                record_authorization(journal,event)
                interval=budget()
        try:
            return process.communicate(payload, timeout=interval)[0]
        except subprocess.TimeoutExpired:
            pass
    # Never hold the decision lock waiting for the full response, or resend stdin.
    while True:
        try:
            return process.communicate(timeout=budget())[0]
        except subprocess.TimeoutExpired:
            pass


def _exchange(args, packet, cancel, timeout):
    active(cancel)
    payload=json.dumps(packet,allow_nan=False).encode()
    env={k:os.environ[k] for k in ('SystemRoot','WINDIR') if k in os.environ}
    deadline=time.monotonic()+timeout
    active(cancel)
    with subprocess.Popen([sys.executable,'-B','-I','-S',*args],
                          cwd=Path(__file__).parent,env=env,
                          stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                          creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0)) as process:
        try:
            raw=_send_and_wait(process, payload, cancel, deadline)
        finally:
            if process.poll() is None:
                process.kill()
                process.communicate()
        active(cancel)
        if process.returncode: raise Failure('abnormal_exit')
        try: return decode(raw)
        except ValueError as exc: raise Failure('invalid_json') from exc


def cli(packet,cancel):
    return _exchange([str(Path(__file__).with_name('offline.py'))], packet,cancel,10)


def propose(intent,target,cancel,attempts,provider=cli,*,journal=None):
    packet=dict(protocol='sca-local-proposal-1',desiredMm=intent['diameterMm'],
                beforeMm=target['diameterMm'],finishedDepthMm=target['depthMm'],feedback=None)
    for attempt in range(1,4):
        active(cancel)
        event=dict(attempt=attempt,provider='offline',inputDigest=digest(packet),
                   sentExternally=False,sendAuthorizedNs=None,feedback=packet['feedback'])
        active(cancel)
        attempts.append(event)
        current = _attempt.set(event)
        folder = _send_journal.set(journal)
        try:
            result=provider(packet,cancel)
        finally:
            _send_journal.reset(folder)
            _attempt.reset(current)
        active(cancel)
        if result=={'status':'clarify'}: raise Failure('clarify')
        if (not isinstance(result,dict) or set(result)!={'status','operation','scope','diameterMm','depthMm'}
                or result['status']!='proposed' or result['operation']!='setDiameter'
                or result['scope']!='single' or any(type(result[k]) not in (int,float) for k in ('diameterMm','depthMm'))):
            raise Failure('invalid_plan')
        event['reply']=result
        if result['diameterMm']==packet['desiredMm'] and result['depthMm']==packet['finishedDepthMm']:
            event['accepted']=True
            return result
        packet['feedback']=dict(error='dimension_conflict',desiredMm=packet['desiredMm'],
                                finishedDepthMm=target['depthMm'],entryMm=target['entryMm'],bottomMm=target['bottomMm'])
        if 'toolEndMm' in target: packet['feedback']['toolEndMm']=target['toolEndMm']
    raise Failure('attempt_limit')

def interpret(rows, history, cancel, events, *, adapter=None, validate=None):
    """Only the editor chooses adapters. Never a write route."""
    if adapter is None:
        raise Failure('未授权真实模型。可继续使用本地尺寸规则。')
    active(cancel)
    return adapter.suggest(rows, history, cancel, events, validate=validate)
