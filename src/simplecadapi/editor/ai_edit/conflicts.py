"""Two-pass scheduling for single-member L2 hole-group operations.

The first pass can authorize planning only. Recheck consumes the traced source
bindings. Neither result replaces cumulative, native geometry verification.
"""
from __future__ import annotations

from collections import deque
from itertools import combinations
import math

from .contract import digest


def hole(target):
    # Edge, bottom edge and wall picks are the same feature within a binding.
    return (target['occurrenceKey'], target['definitionBindingKey'], target['wallToken'])


def _overlap(a, b):
    # Conservative swept boxes in definition coordinates. A possible touch is
    # sufficient to stop. Exact material differences are still mandatory later.
    def bounds(task):
        h = task['target']
        r = (task.get('intent') or h)['diameterMm'] / 2
        return [(min(p, q) - r, max(p, q) + r) for p, q in zip(h['entryMm'], h['bottomMm'])]
    return all(max(low, start) <= min(high, end) + 0.01
               for (low, high), (start, end) in zip(bounds(a), bounds(b)))


def _impact(task, binding=None):
    h = task['target']
    selected = task['intent']
    part = h['occurrenceKey']
    point = digest(hole(h))
    record = dict(
        readSet=['axis/' + point, 'depth/' + point, 'placement/' + part],
        writeSet=['diameter/' + point] if selected else [],
        affectedOccurrences=[part],
        regions=dict(allowedAdd=[], allowedRemove=[] if not selected else [
            dict(kind='annulus', start=h['entryMm'], end=h['bottomMm'],
                 innerMm=h['diameterMm'] / 2, outerMm=selected['diameterMm'] / 2)],
            preserve='allOutsideApprovedRegions'),
        acceptance=dict(finalDiameterMm=selected['diameterMm'] if selected else None,
                        depthMm=h['depthMm'], keepAxis=True, keepEntry=True,
                        keepOtherDiameterMm=(selected or {}).get('keepOtherDiameterMm'),
                        after=task.get('after', [])),
        unknowns=['待核查源码与成员关系'] if selected else ['待确认意图'])
    if binding is not None:
        key = digest([binding['originalSha256'], binding['scope'], binding['table']])
        record['readSet'] += ['table/' + key, 'origin/' + digest(binding['origin'])]
        record['writeSet'].append('radius/' + key + '/' + binding['memberKey'])
        record['sourceWrites'] = binding['writeSet']
        record['sharedReaders'] = binding['readers']
        record['unknowns'] = []
    return record


def _edge(kind, a, b, reason):
    return {'kind': kind, 'from': a, 'to': b, 'reason': reason}


def access_edges(impacts):
    """Directed producer-before-reader edges and unordered write conflicts."""
    edges = []
    for a, b in combinations(impacts, 2):
        left, right = impacts[a], impacts[b]
        if set(left['writeSet']).intersection(right['writeSet']):
            edges.append(_edge('conflict', a, b, '写入同一参数，需统一要求或明确默认值与例外'))
        for src, dst in ((a, b), (b, a)):
            if set(impacts[src]['writeSet']).intersection(impacts[dst]['readSet']):
                edges.append(_edge('dependency', src, dst, '读取前项的写入结果，需在中间模型重新定位'))
    return edges


def schedule(ids, edges, aliases=None):
    """Collapse equivalent edits, explain cycles and block their entire forward closure."""
    alias = {k: k for k in ids}
    alias.update(aliases or {})
    # A one-way order between identical operations is satisfied by their
    # single execution. A real cycle in the original graph remains an error.
    cyclic=set()
    if aliases:
        _,raw_cycles=schedule(ids,edges)
        cyclic={node for cycle in raw_cycles for node in cycle}
    children = {alias[name]: [] for name in ids}
    blocked = set()
    for edge in edges:
        a, b = alias[edge['from']], alias[edge['to']]
        if edge['kind'] in ('conflict', 'unknown'):
            blocked.update((a, b))
        elif edge['kind'] == 'dependency' and b not in children[a]:
            if a!=b or edge['from']==edge['to'] or edge['from'] in cyclic or edge['to'] in cyclic:
                children[a].append(b)

    # BFS gives the shortest return path from each vertex. Keep one shortest
    # explanation per strongly connected component, including alias self-loops.
    reachable = {}
    shortest = {}
    for start in children:
        paths = {start: [start]}
        queue = deque([start])
        while queue:
            node = queue.popleft()
            for child in children[node]:
                if child == start:
                    shortest.setdefault(start, paths[node] + [start])
                elif child not in paths:
                    paths[child] = paths[node] + [child]
                    queue.append(child)
        reachable[start] = set(paths)
    cycles = []
    covered = set()
    for start in sorted(shortest, key=lambda k: len(shortest[k])):
        if start not in covered:
            cycles.append(shortest[start])
            covered.update(k for k in reachable[start] if start in reachable[k])
    blocked.update(shortest)
    waiting = {k for start in blocked for k in reachable[start]}
    # Preserve user order wherever possible; dependencies take precedence.
    todo = [k for k in children if k not in waiting]
    order = []
    while todo:
        ready = next(k for k in todo if not any(k in children[parent] for parent in todo))
        todo.remove(ready)
        order.append(ready)
    return order, cycles


def _pair(a, b):
    left, right = a['intent'], b['intent']
    ha, hb = a['target'], b['target']
    if ha['occurrenceKey'] != hb['occurrenceKey'] or ha['definitionBindingKey'] != hb['definitionBindingKey']:
        return 'unknown', '跨实例或跨基线的成员关系尚未验证，需分别提交'
    if hole(ha) == hole(hb):
        if not left or not right:
            return 'unknown', '同一孔还有未明确的要求'
        if left['diameterMm'] != right['diameterMm']:
            return 'conflict', f'同一孔要求 Ø{left["diameterMm"]:g} 和 Ø{right["diameterMm"]:g} mm，需择一或改写'
        global_values = {v['keepOtherDiameterMm'] for v in (left, right) if 'keepOtherDiameterMm' in v}
        if len(global_values) > 1:
            return 'conflict', '同孔的其余成员末态要求不一致'
        return 'equivalent', '相同目标及直径，只执行一次，保留各任务记录'
    if left and right:
        for first, second in ((left, right), (right, left)):
            if ('keepOtherDiameterMm' in first
                    and first['keepOtherDiameterMm'] != second['diameterMm']):
                return 'conflict', '修改邻孔与其余孔最终直径约束冲突'
    if _overlap(a, b):
        return 'conflict', '孔的材料变化或保留区域可能连通，需调整尺寸'
    return None


def screen(items):
    edges = []
    impacts = {}
    aliases = {}
    for row in items:
        name = row['id']
        impacts[name] = _impact(row)
        if row['intent'] is None:
            edges.append(_edge('unknown', name, name, '要求未明确，请查看本项对话'))
        for parent in row['after']:
            edges.append(_edge('dependency', parent, name, '指定的前置任务'))
    for left, right in combinations(items, 2):
        relation = _pair(left, right)
        if relation:
            kind, reason = relation
            a, b = left['id'], right['id']
            edges.append(_edge(kind, a, b, reason))
            if kind == 'equivalent':
                aliases.setdefault(b, aliases.get(a, a))
    ids = [row['id'] for row in items]
    order, cycles = schedule(ids, edges, aliases)
    operations = []
    for leader in order:
        group = [row for row in items if aliases.get(row['id'], row['id']) == leader]
        first = group[0]
        desired = dict(first['intent'])
        for row in group:
            if 'keepOtherDiameterMm' in row['intent']:
                desired['keepOtherDiameterMm'] = row['intent']['keepOtherDiameterMm']
        operations.append(dict(id=leader, ids=[row['id'] for row in group],
                               after=list(dict.fromkeys(p for row in group for p in row['after'] if aliases.get(p,p)!=leader)),
                               pick=first['pick'], target=first['target'], intent=desired))
    included = [name for op in operations for name in op['ids']]
    excluded = [name for name in ids if name not in included]
    if operations and excluded:
        operations[0]['pending'] = [{k: row[k] for k in ('id', 'target', 'intent')}
                                    for row in items if row['id'] in excluded]
    return dict(edges=edges, cycles=cycles, included=included, excluded=excluded,
                partial=bool(included and excluded), operations=operations, impacts=impacts)


def _match_member(target, members):
    match = [row for row in members
             if math.dist(target['bottomMm'][:2], row['pointMm']) <= 1e-6
             and abs(target['diameterMm'] - row['radiusMm'] * 2) <= 1e-6]
    if len(match) != 1:
        raise ValueError('成品与孔组成员无法唯一对应')
    return match[0]['key']


def _recheck(operations, bindings):
    """Reject unsafe overlap after plan_guard has validated each individual L2 plan."""
    if not 1 <= len(operations) == len(bindings) <= 4:
        raise ValueError('缺少逐项来源计划')
    impacts = {}
    fields = ('path', 'scope', 'originalSha256', 'equivalentSha256', 'definitionId',
              'definitionBindingKey', 'occurrenceKey', 'table', 'members', 'overrideName',
              'readers', 'writeSet')
    first = bindings[0]
    members = first['members']
    final = {row['key']: row['radiusMm'] * 2 for row in members}
    if not final or len(final) != len(members):
        raise ValueError('成员为空或重复')
    modified = set()
    seen = set()
    for op, b in zip(operations, bindings):
        ids = op['ids']
        if (not ids or op['id'] != ids[0] or len(ids) != len(set(ids))
                or seen.intersection(ids) or not set(op.get('after', [])) <= seen):
            raise ValueError('执行次序与前置或等价任务不符')
        seen.update(ids)
        if (any(b[field] != first[field] for field in fields)
                or b['level'] != 'L2' or b['parameterImpact']['scope'] != 'member'
                or not b['writeSet'] or not b['readers'] or b['uses'] != [b['occurrenceKey']]):
            raise ValueError('共享声明、读取者或范围不一致，无法联合渲染')
        h = op['target']
        key = b['memberKey']
        if (key in modified or key != _match_member(h, members)
                or any(b[k] != h[k] for k in ('definitionId', 'definitionBindingKey', 'occurrenceKey'))
                or b['radiusMm'] * 2 != op['intent']['diameterMm'] or op['id'] in impacts):
            raise ValueError('成员重复或与约定直径、实例不符')
        final[key] = op['intent']['diameterMm']
        modified.add(key)
        impacts[op['id']] = _impact(op, b)
    for op, b in zip(operations, bindings):
        required = op['intent'].get('keepOtherDiameterMm')
        if required is not None and any(abs(d - required) > 0.01
                                        for k, d in final.items() if k != b['memberKey']):
            raise ValueError('组合结果无法保证其余成员的末态直径')
    pending = operations[0].get('pending', [])
    for row in pending:
        if row['id'] in seen or _match_member(row['target'], members) in modified:
            raise ValueError('未决任务与预览写入同一成员')
    for op in operations:
        for other in operations + pending:
            if op is not other and _pair(op, other):
                raise ValueError('计划复筛发现成员、基准、材料或末态冲突')
    edges = access_edges(impacts)
    if edges:
        raise ValueError('计划出现未批准的写后读或共享写入')
    return dict(impacts=impacts, edges=edges, finalDiameterMm=final, protectedIds=[r['id'] for r in pending])


def recheck(operations, bindings):
    try:
        return _recheck(operations, bindings)
    except (KeyError, IndexError, TypeError, AttributeError, OverflowError) as exc:
        raise ValueError('计划复筛缺少可验证的来源、顺序或成员证据') from exc
