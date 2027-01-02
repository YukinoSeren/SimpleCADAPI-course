"""Board state is in the same locked SQLite journal as the version pointer.
Only a digest of the browser's independent board capability is stored.
"""
from __future__ import annotations

import json
import time

from .contract import digest, exact
from .studio import Conflict


def _empty():
    return dict(revision=0, items=[], events=[])


def _revision(value):
    if type(value) is not int or not 0 <= value < 2**53:
        raise ValueError('清单修订无效')
    return value


def checked(state, key, revision=None):
    data = state.get('boards', {}).get(key, _empty())
    if revision is not None and _revision(revision) != data['revision']:
        raise Conflict('清单已更新，请刷新并重新审阅')
    if (_revision(data['revision']) != len(data['events'])
            or any(e['revision'] != n for n,e in enumerate(data['events'],1))
            or not data['events'] and data['items']
            or data['events'] and data['events'][-1]['digest'] != digest(data['items'])):
        raise Conflict('清单修订证据不一致，停止操作')
    return data


def _record(data, items, op, **fields):
    data['revision'] += 1
    data['events'].append(dict(revision=data['revision'], op=op, digest=digest(items),
                               timeNs=time.time_ns(), **fields))
    data['items'] = items


def _state_view(data, head, binding_id):
    from .board import analyse
    items = [dict(i, stale=i['head'] != head or i['pick']['bindingId'] != binding_id) for i in data['items']]
    graph = analyse(data['items'])
    if any(i['stale'] for i in items):
        graph = {**graph, 'operations': [], 'included': [], 'excluded': [i['id'] for i in items],
                 'partial': True}
    return dict(revision=data['revision'], items=items, graph=graph)


def view(service, key):
    head = service.current()
    with service.history.board_lock(head) as state:
        data = checked(state, key)
        archives = []
        singles = {e['versionId']:e['archiveDigest'] for e in data['events'] if e['op']=='singleArchive'}
        seals = {e['versionId']:e['archiveDigest'] for e in data['events'] if e['op']=='archive'}
        for version in state['versions'].values():
            single = version['metadata'].get('immediate')
            if single and single['board'] == key:
                if digest(single)!=version['metadata'].get('immediateDigest'):
                    raise Conflict('即时任务的归档摘要异常')
                if single.get('queued') and singles.pop(version['versionId'],None) != digest(single):
                    raise Conflict('单项清单与归档不一致')
                archives.append(dict(versionId=version['versionId'], items=single['items'],
                                     results=single['results'], revision=single['revision']))
            batch = version['metadata'].get('batch')
            if batch and batch['board'] == key:
                frozen = {k:v for k,v in batch.items() if k not in ('results','batchDigest')}
                if (seals.pop(version['versionId'],None)!=digest(batch)
                        or digest(frozen)!=batch['batchDigest']
                        or digest(batch['items'])!=batch['itemsDigest']
                        or set(batch['results'])!={i['id'] for i in batch['items']}):
                    raise Conflict('批次归档摘要异常，请核查版本库')
                archives.append(dict(versionId=version['versionId'], items=batch['items'],
                                     results=batch['results'], revision=batch['revision']))
        if seals or singles: raise Conflict("缺少对应的批次归档版本")
        return dict(_state_view(data, head, service.binding.binding_id), archives=archives)


def _mutate(data, action, head, targets):
    from .board import change
    items = data['items']
    op = action['op']
    if op in ('add', 'repick', 'addMany'):
        previous = {v['id'] for v in items}
        for pick, target in targets:
            command = action if op != 'addMany' else dict(op='add', pick=pick, text=action['text'])
            items = change(items, command, target=target)
        for item in items:
            if item['id'] not in previous or item['id'] == action.get('id'):
                item['head'] = head
    else:
        items = change(items, action)
    if len(items) > 1 and any(i.get('single') for i in items):
        raise ValueError('此项需单独预览，请先处理已有清单，或使用立即预览。')
    if len(items) > 8 or len(json.dumps(items, ensure_ascii=False).encode()) > 128 * 1024:
        raise ValueError('本地清单超过 8 项或 128 KiB，请缩小批次')
    return items


def edit(service, key, body):
    exact(body, 'head revision action')
    if digest(body['head']) != digest(service.current()):
        raise Conflict('版本已更新，请重新定位')
    revision = _revision(body['revision'])
    action = body['action']
    if not isinstance(action, dict) or not isinstance(action.get('op'), str):
        raise ValueError('清单操作无效')
    op = action['op']
    picks = []
    if op == 'addMany':
        exact(action, 'op picks text')
        picks = action['picks']
        if not isinstance(picks, list) or not 2 <= len(picks) <= 4:
            raise ValueError('多选需 2 至 4 个不同的孔')
    elif op in ('add', 'repick'):
        picks = [action.get('pick')]
    targets = [(p, service._pick(dict(head=body['head'], pick=p))) for p in picks]
    if len({(t['occurrenceKey'], t['wallToken']) for _, t in targets}) != len(targets):
        raise ValueError('同一目标不能重复加入多选')
    with service.history.board_lock(body['head'], save=True) as state:
        data = checked(state, key, revision)
        if len(state.get('boards', {})) >= 32 and key not in state['boards']:
            raise Conflict('此样件的清单数已达上限')
        if len(data['events']) >= 1024:
            raise Conflict('本地清单修订上限已到，请另建样件')
        before = {v['id']: v for v in data['items']}
        items = _mutate(data, action, body['head'], targets)
        removed = [v for k,v in before.items() if not any(row['id']==k for row in items)]
        _record(data, items, op, removed=removed, order=[x['id'] for x in items])
        _state_view(data, body['head'], service.binding.binding_id)
        state.setdefault('boards', {})[key] = data
    # This is a convenience for the open window. The cross-process barrier is
    # checked under the write lock, even if this process never saw the edit.
    for job in list(service.jobs.values()):
        one = job.request.get('immediate') or {}
        batch = job.request.get('batch') or (one if one.get('queued') else None)
        if (batch and batch['board'] == key and batch['revision'] <= revision
                and job.status in ('queued', 'running', 'ready')):
            job.cancel()
    return view(service, key)


def check_single(state, one):
    """A whole-list compare-and-swap for one individually reviewed feature."""
    data = checked(state, one['board'], one['revision'])
    if (one.get('queued') is not True or len(data['items']) != 1
            or digest(data['items']) != digest(one['items'])):
        raise Conflict('单项清单已改变，请重新核对')
    item = data['items'][0]
    feature = item.get('single')
    if (not feature or item['intent'] or item['after'] or feature['operation']=='setDiameter'
            or not item.get('head')):
        raise Conflict('单项要求或依赖无效')
    from .dimensions import parse
    if digest(parse(feature['requestText'], item['target'])) != digest(feature):
        raise Conflict('单项尺寸与清单不一致')
    return item


def freeze_single(service, key, body):
    exact(body, 'head key id revision')
    if body['head'] != service.current():
        raise Conflict('基线已变化，请重新定位')
    with service.history.board_lock(body['head']) as state:
        rows = checked(state, key, body['revision'])['items']
        one = dict(board=key, revision=body['revision'], items=rows, queued=True)
        item = check_single(state, one)
        if item['id'] != body['id'] or item['head'] != body['head']:
            raise Conflict('目标或版本已更新')
    if digest(service._pick(item)) != digest(item['target']):
        raise Conflict('目标已变化，请重新选择')
    return dict(head=item['head'], pick=item['pick'], intent=item['single'], immediate=one)


def archive_single(state, one, version_id):
    item = check_single(state, one)
    result = one['results'].get(item['id'])
    if (len(one['results'])!=1 or not result or result['operation']!=item['id']
            or digest(result['before'])!=digest(item['target']) or not result['memberKey']):
        raise Conflict('单项清单与验收记录不符')
    _record(state['boards'][one['board']], [], 'singleArchive',
            versionId=version_id, archiveDigest=digest(one))


def freeze(service, key, body):
    exact(body, 'head revision key')
    if digest(body['head']) != digest(service.current()):
        raise Conflict('基线已变化，请重新定位')
    revision = _revision(body['revision'])
    with service.history.board_lock(body['head']) as state:
        data = checked(state, key, revision)
        items = data['items']
        if not items:
            raise Conflict('清单为空')
        if any(i.get('single') for i in items):
            raise Conflict('存在需要单独预览的特征，不能合并扩孔。')
        result = _state_view(data, body['head'], service.binding.binding_id)
        if any(row['stale'] for row in result['items']):
            raise Conflict('存在旧定位，请在当前模型逐项重新拾取或移除')
        graph = result['graph']
        ids = {i['id'] for i in items}
        accepted, excluded = set(graph['included']), set(graph['excluded'])
        mapped = [v for operation in graph['operations'] for v in operation['ids']]
        if (not accepted or accepted & excluded or accepted | excluded != ids
                or len(items) != len(ids) or len(mapped) != len(accepted) or set(mapped) != accepted
                or graph['partial'] is not bool(excluded) or not 1 <= len(graph['operations']) <= 4):
            raise Conflict('没有可证明独立的完整操作，请解决冲突或补充规格')
    for i in items:
        if digest(service._pick(i)) != digest(i['target']):
            raise Conflict('实测定位已改变，请重新拾取')
    return dict(board=key, revision=revision, items=items, itemsDigest=digest(items),
                graph=graph, head=body['head'])


def check_state(state, batch, *, writing=False):
    data = checked(state, batch['board'], batch['revision'])
    if digest(data['items']) != batch['itemsDigest'] or digest(batch['items']) != batch['itemsDigest']:
        raise Conflict('清单内容已改变')
    if writing:
        if not data['items'] or any(i['head'] != batch['head'] for i in data['items']):
            raise Conflict('清单基线无效')
        from .board import analyse
        graph = batch['graph']
        frozen = {k:v for k,v in batch.items() if k not in ('results','batchDigest')}
        if digest(frozen) != batch['batchDigest']:
            raise Conflict('批次摘要不符')
        if digest(graph) != digest(analyse(data['items'])):
            raise Conflict('当前冲突图与申请不一致')
        ids = [i['id'] for i in data['items']]
        if (graph['partial'] is not False or graph['excluded'] != []
                or sorted(graph['included']) != sorted(ids) or set(ids) != set(batch['results'])):
            raise Conflict('部分预览不可应用，请生成完整预览')
        members = set()
        for op in graph['operations']:
            result = batch['results'].get(op['id'])
            if (not isinstance(result,dict) or not result.get('memberKey')
                    or result['memberKey'] in members or result.get('operation')!=op['id']
                    or digest(result.get('before'))!=digest(op['target'])
                    or any(batch['results'].get(t)!=result for t in op['ids'])):
                raise Conflict('合并任务、原始成员或前态不符')
            members.add(result['memberKey'])
            a,b=result['before'],result['after']
            if (a['occurrenceKey']!=b['occurrenceKey'] or a['definitionId']!=b['definitionId']
                    or abs(a['depthMm']-b['depthMm'])>0.01
                    or abs(b['diameterMm']-op['intent']['diameterMm'])>0.01
                    or any(abs(x-y)>0.01 for x,y in zip(a['entryMm'],b['entryMm'],strict=True))):
                raise Conflict('归档成员末态与意图不符')


def archive(state, batch, version_id):
    check_state(state, batch, writing=True)
    data = state['boards'][batch['board']]
    _record(data, [], 'archive', versionId=version_id, archiveDigest=digest(batch))
