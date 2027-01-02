"""Account for abandoned offline tasks without replaying them or rewriting prior audit logs."""
import json
import msvcrt
import re
from . import transaction_files as fs


def acquire(folder):
    lease=(folder/'session.lock').open('xb+')
    try:
        msvcrt.locking(lease.fileno(),msvcrt.LK_NBLCK,1)
        return lease
    except Exception:
        lease.close()
        raise


def _inactive(path):
    if not path.exists():
        return False
    fs.inspect(path)
    with path.open('rb') as stream:
        try:
            msvcrt.locking(stream.fileno(),msvcrt.LK_NBRLCK,1)
        except PermissionError:
            return False
        return True


_NEXT = {
    'queued': {'running','cancelled','blocked'},
    'running': {'running','ready','cancelled','blocked'},
    'ready': {'writing','cancelled','blocked'},
    'writing': {'cancelling','cancelled','applied','blocked','recovery_required'},
    'cancelling': {'cancelled','recovery_required'},
    'blocked': {'cancelled'},
    'cancelled': set(), 'applied': set(), 'recovery_required': set(),
}


def _unique(pairs):
    value=dict(pairs)
    if len(value)!=len(pairs):
        raise ValueError('任务记录字段重复')
    return value


def _last_event(folder):
    """Validate the whole series before deriving a status or a replay sequence."""
    record=json.loads(fs.read_file(folder/'task.json')[0],object_pairs_hook=_unique)
    events=record['events']
    if (record['taskId']!=folder.name or record.get('protocol','sca-ai-job-1')!='sca-ai-job-1'
            or type(record.get('taskRevision',1)) is not int or record.get('taskRevision',1)!=1
            or not isinstance(events,list) or not events or not all(isinstance(e,dict) for e in events)):
        raise ValueError('任务身份或事件清单无效')
    # Older v1 journals predate both billingStatus and event numbers. They can
    # supply a read-only status only if the entire series uses the old format.
    legacy='billingStatus' not in record and all('sequence' not in e for e in events)
    previous=None
    for index,event in enumerate(events,1):
        phase=event['phase']
        if (not legacy and (type(event.get('sequence')) is not int or event['sequence']!=index)
                or phase not in _NEXT or previous is not None and phase not in _NEXT[previous]
                or index==1 and phase!='queued' and not (legacy and len(events)==1)):
            raise ValueError('任务事件顺序无效')
        previous=phase
    return previous,len(events)


def interrupted(store,versions,moves=None):
    """A held OS lock belongs to a live session. Journaled task IDs take precedence."""
    directory=store/'jobs'
    if not directory.exists():
        return []
    fs.inspect(directory,directory=True)
    recorded={(n.get('metadata') or {}).get('taskId'):n['versionId'] for n in versions}
    recorded.update({key:value["versionId"] for key,value in (moves or {}).items()})
    rows=[]
    for folder in directory.iterdir():
        if not re.fullmatch('[0-9a-f]{32}',folder.name):
            continue
        committed=recorded.get(folder.name)
        try:
            fs.inspect(folder,directory=True)
            lock=folder/'session.lock'
            if lock.exists() and not _inactive(lock):
                continue
            phase,_=_last_event(folder)
            if (phase=='applied' and committed) or (phase in ('blocked','cancelled') and not committed):
                continue
            status='applied' if committed else (
                'interrupted' if lock.exists() and phase in ('queued','running','ready') else 'check')
            rows.append(dict(taskId=folder.name,status=status,versionId=committed))
        except (KeyError,IndexError,OSError,ValueError,TypeError,RecursionError,fs.HistoryError):
            rows.append(dict(taskId=folder.name,status='applied' if committed else 'check',versionId=committed))
    return rows


def prior_task(store,task_id,moves):
    """Only the original page/key may request this redacted cross-process status."""
    if not re.fullmatch('[0-9a-f]{32}',task_id):
        raise fs.HistoryError('任务标识无效')
    parent=store/'jobs'
    folder=parent/task_id
    fs.inspect(parent,directory=True)
    fs.inspect(folder,directory=True)
    lock=folder/'session.lock'
    try:
        active=lock.exists() and not _inactive(lock)
        status,sequence=_last_event(folder)
    except (KeyError,IndexError,OSError,ValueError,TypeError,RecursionError,fs.HistoryError):
        status,sequence='check',0
    if task_id in moves:
        status='applied'
    elif status not in ('cancelled','blocked','check'):
        if active:
            status='in_other_session'
        elif status in ('queued','running','ready') and lock.exists():
            status='interrupted'
        else:
            status='check'
    messages={'applied':'该请求已提交，请核对历史版本。','blocked':'任务已中止。',
              'cancelled':'任务已取消。','in_other_session':'任务仍在另一会话，请在原窗口操作。',
              'interrupted':'上一会话中断，预览已作废。','check':'结果待核查，请核对历史版本。'}
    return dict(id=task_id,status=status,sequence=sequence,preview=None,version=moves.get(task_id),
                message=messages[status]+' 未自动重试。')
