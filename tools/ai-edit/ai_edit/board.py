"""Value operations on a single workspace's frozen, local editing list.

The service resolves picks under the native lock and owns revision CAS,
persistence, cancellation, and access control. No subprocess or file access here.
"""
from __future__ import annotations

from copy import deepcopy
from uuid import uuid4

from . import conflicts, dialogue
from .contract import check_pick, exact

_FIELDS = {
    'add': 'op pick text',
    'message': 'op id text',
    'choose': 'op id choice',
    'repick': 'op id pick',
    'remove': 'op id',
    'move': 'op id index',
    'depends': 'op id after',
}


def _check(items):
    if not isinstance(items, list) or len(items) > 8:
        raise ValueError('清单最多保存 8 项')
    ids = {item['id'] for item in items}
    if len(ids) != len(items):
        raise ValueError('任务身份重复')
    # Old picks are read-only after a rebind. Permit correcting them one by
    # one, even if a duplicate still carries the previous definition key.
    groups = {}
    for row in items:
        groups.setdefault(row['pick']['bindingId'], set()).add(conflicts.hole(row['target']))
    if any(len(group) > 4 for group in groups.values()):
        raise ValueError('一个批次最多支持 4 个不同孔')
    for item in items:
        deps = item['after']
        if (not isinstance(deps, list) or not all(isinstance(d, str) for d in deps)
                or len(set(deps)) != len(deps) or not set(deps) <= ids - {item['id']}):
            raise ValueError('前置任务无效、重复或指向自身')
        if len(item['messages']) > 80:
            raise ValueError('对话已达上限，请另建任务，原记录保留')


def change(items, action, *, target=None):
    """Return detached JSON values; failed changes leave every thread intact."""
    _check(items)
    if not isinstance(action, dict) or not isinstance(action.get('op'), str) or action['op'] not in _FIELDS:
        raise ValueError('未知清单动作')
    op = action['op']
    supplied = op == 'add' and 'original' in action
    exact(action, _FIELDS[op] + (' original' if supplied else ''))
    if supplied:
        original = action['original']
        if not isinstance(original, str) or not original.strip() or len(original)>300 or '\0' in original:
            raise ValueError('要求原文无效')
        original.encode('utf8')
    rows = deepcopy(items)
    if op in ('add', 'repick'):
        pick = check_pick(action['pick'])
        if (not isinstance(target, dict) or target.get('blind') is not True
                or any(pick[key] != target.get(key) for key in (
                    'occurrenceKey', 'definitionBindingKey', 'kind', 'topologyToken', 'bindingId'))):
            raise ValueError('盲孔与原生命中身份不一致')
    if op == 'add':
        task = dict(id=uuid4().hex, revision=1, target=target, pick=pick, original=action['text'],
                    messages=[], after=[])
        if action['text'] == '':
            task.update(intent=None, choices=[])
            task['messages'].append(dict(role='assistant', revision=1, origin='local',
                                         text='已暂存目标，请补充修改要求。'))
        else:
            dialogue.message(task, action['text'])
        if supplied:
            if not (task['intent'] or task.get('single')) or len(task['messages']) < 2:
                raise ValueError('建议无法核实，请核对目标和尺寸。')
            task['original'] = original
            task['messages'][0]['origin'] = 'proposal'
        rows.append(task)
    else:
        pos = next((i for i, row in enumerate(rows) if row['id'] == action['id']), None)
        if pos is None:
            raise ValueError('任务已不在当前清单')
        task = rows[pos]
        if op == 'remove':
            if any(task['id'] in row['after'] for row in rows):
                raise ValueError('有其他任务依赖此项，请先处理前置关系')
            rows.pop(pos)
        elif op == 'move':
            index = action['index']
            if type(index) is not int or not 0 <= index < len(rows):
                raise ValueError('清单位置无效')
            rows.insert(index, rows.pop(pos))
        elif op == 'depends':
            # Dependencies and order change the batch revision only. Neither
            # is a new intent; in particular they cannot renew a retry budget.
            task['after'] = action['after']
        else:
            task['revision'] += 1
            if op == 'message':
                dialogue.message(task, action['text'])
                if not task['original']:
                    task['original'] = action['text']
            elif op == 'choose':
                dialogue.choose(task, action['choice'])
            else:
                dialogue.reset(task, pick, target)
    _check(rows)
    return deepcopy(rows)


def analyse(items):
    _check(items)
    return conflicts.screen(deepcopy(items))
