"""Ordinary annotations stay local, board-scoped and outside the instruction stream."""
from copy import deepcopy
from .contract import digest, exact

_LIMIT=80
_VECTORS={'localCadPointMm','label_offset_local_mm','anchor_world_mm_at_save'}
_REQUIRED={'id','text','occurrenceKey'}|_VECTORS

def validate(notes):
    if not isinstance(notes,list) or len(notes)>_LIMIT:
        raise ValueError('单版普通批注最多 80 条')
    ids=set()
    for n in notes:
        if not isinstance(n,dict) or not _REQUIRED<=n.keys() or n.keys()-_REQUIRED-{'entityId','topologyToken','poseRevision'}:
            raise ValueError('批注字段与检查记录格式不符')
        if any(not isinstance(n[k],str) or not n[k].strip() or len(n[k].encode())>4096
               for k in set(n)-_VECTORS-{'poseRevision'}):
            raise ValueError('批注文本或锚点无效')
        if n['id'] in ids:raise ValueError('批注编号重复')
        ids.add(n['id'])
        for key in _VECTORS:
            v=n[key]
            if not isinstance(v,list) or len(v)!=3 or any(type(x) not in (float,int) or abs(x)>=1e8 or x!=x for x in v):
                raise ValueError('批注坐标无效')
        pose=n.get('poseRevision',0)
        if type(pose)!=int or not 0<=pose<2**53:raise ValueError('批注姿态无效')

def checked(data):
    from .studio import Conflict
    if type(data.get('revision'))!=int or data['revision']<0 or not isinstance(data.get('versions'),dict):
        raise Conflict('批注版本无效')
    if digest([data['revision'],data['versions']])!=data.get('digest'):raise Conflict('普通批注完整性核查失败')
    for item in data['versions'].values():validate(item['annotations'])

def advance(data):
    data['revision']+=1
    data['digest']=digest([data['revision'],data['versions']])

def copy_snapshot(state,source,destination):
    for data in state.get('ordinaryNotes',{}).values():
        checked(data)
        if source in data['versions']:
            data['versions'][destination]=deepcopy(data['versions'][source])
            advance(data)

def handle(service,board,body,writing):
    from .studio import Conflict
    exact(body,'head revision annotations' if writing else '')
    current=service.current()
    model=service.official.revision['model_revision']
    with service.history.board_lock(current,save=writing) as state:
        notes=state.setdefault('ordinaryNotes',{})
        data=notes.get(board)
        if data is None:
            if writing and len(notes)>=32:raise Conflict('普通批注空间已达上限')
            data=dict(revision=0,versions={})
        else:checked(data)
        version=current['versionId']
        if writing:
            if (type(body['revision'])!=int or data['revision']!=body['revision']
                or digest(body['head'])!=digest(current)):
                raise Conflict('批注或版本已变化，请先刷新核对')
            validate(body['annotations'])
            if any(n['occurrenceKey'] not in service.binding.occurrences for n in body['annotations']):
                raise ValueError('批注对象已失效，请重新点选')
            data['versions'][version]=dict(modelRevision=model,annotations=deepcopy(body['annotations']))
            advance(data)
            notes[board]=data
        return dict(head=current,revision=data['revision'],versions=data['versions'])
