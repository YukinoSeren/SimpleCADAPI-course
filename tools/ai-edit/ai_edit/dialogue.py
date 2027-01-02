"""Offline, per-thread decisions. A suggestion is never an executable instruction."""
from __future__ import annotations

from decimal import Decimal
import re

from .contract import digest, intent

_NUMBER = r'[1-9][0-9]{0,2}(?:\.[0-9]{1,3})?'
_UNIT = r'(?:mm|毫米)'
_GLOBAL = re.compile(
    r'[,，;；。]?\s*(?:其余|其他)(?:的)?孔(?:最终)?(?:都|均|全部)?保持\s*'
    r'(?:孔径|直径)?\s*[ØøΦφ]?\s*(' + _NUMBER + r')\s*' + _UNIT + r'?\s*[。.]?\s*$', re.I)
_BIGGER = re.compile(
    r'(?:请)?(?:把|将)?(?:这个孔|此孔|所选孔|孔径|直径)?(?:改|调|扩)?(?:大|增大|扩大)(?:点|一点|一些|些)?[。！!]?$')
_DELTA = re.compile(
    r'(?:(?:这个孔|此孔|所选孔)的?)?(?:直径|孔径)?(?:再)?(?:加|增加|增大)'
    r'([0-9]{1,3}(?:\.[0-9]{1,3})?)' + _UNIT + r'[。]?$', re.I)
_REVISE = re.compile(
    r'(?:孔径|直径)?(?:改成|改到|改为|换成|设为|试)(?:[ØøΦφ])?(' + _NUMBER + r')' + _UNIT + r'[。]?$', re.I)


def _turn(task, role, text, **extras):
    turn = dict(role=role, text=text, revision=task['revision'], **extras)
    task['messages'].append(turn)


def _reply(task, text):
    _turn(task, 'assistant', text, origin='local')


def _canonical(value):
    return intent(f'直径改到 {value} mm，孔深不变，只改这个孔')


def _record(task, desired):
    if desired['diameterMm'] <= task['target']['diameterMm'] + 0.01:
        _reply(task, '该直径未超出原孔径与 0.01 mm 尺寸容差。当前只支持平底盲孔扩径，请重新指定。')
        return
    scope = task.get('keepOtherDiameterMm')
    if scope is not None:
        desired['keepOtherDiameterMm'] = scope
    task['intent'] = desired
    constraint = '' if scope is None else f' 同组其余孔最终都须保持 Ø{scope:g} mm。'
    _reply(task, f'仅此孔 Ø{task["target"]["diameterMm"]:g} → Ø{desired["diameterMm"]:g} mm，'
                 f'轴线及深度 {task["target"]["depthMm"]:g} mm 不变。{constraint}已列入清单，尚未写入。')


def _suggest(task, increments):
    old = Decimal(str(task['target']['diameterMm']))
    depth = task['target']['depthMm']
    lines = [f'实测 Ø{old:g} mm，深 {depth:g} mm。以下假设均从实测值出发，单孔扩径，轴线、孔深不变，不累计。']
    for inc in increments:
        new = old + inc
        if inc <= Decimal('0.01') or not Decimal('1') <= new < 1000 or new != new.quantize(Decimal('.001')):
            continue
        label = f'试 Ø{new:g} mm，单侧多切 {inc / 2:g} mm'
        token = digest([task['id'], task['revision'], task['target'], label])[:32]
        task['choices'].append(dict(id=token, label=label, diameterMm=float(new)))
        lines.append(label)
    if not task['choices']:
        _reply(task, '无法将该增量转换成有效的绝对直径，请明确绝对直径、孔深及单孔范围。')
        return
    lines.append('选择只确定试算要求，需另行预览。剩余壁厚、干涉与配合尚未核实。')
    _reply(task, '\n'.join(lines))


def message(task, text):
    if not isinstance(text, str) or not text.strip() or len(text) > 300 or '\0' in text:
        raise ValueError('请输入 1 到 300 个字符的有效要求')
    text.encode('utf8')
    task.pop('single', None)
    prior = task.get('intent')
    task.update(intent=None, choices=[])
    _turn(task, 'user', text)
    match = _GLOBAL.search(text)
    if match:
        task['keepOtherDiameterMm'] = float(match[1])
        text = text[:match.start()]
    # Do not collapse separated digits, discard unmatched clauses, or use a
    # model to guess what a malformed instruction probably meant.
    if re.search(r'(?<=[0-9.])[\s，,。；;]+(?=[0-9.])', text):
        _reply(task, '尺寸含有分隔符，请核对数值并用连续数字和小数点重写。')
        return
    compact = re.sub(r'\s+', '', text)
    try:
        wanted = intent(text)
    except ValueError:
        wanted = None
    if (not wanted and re.search(r'(?:直径|孔径|[ØøΦφ])',compact)
        and re.search(r'(?:其余|其他)(?:的)?孔|(?:只改|仅改|仅修改|只修改)(?:这一个孔|这个孔|所选孔|此孔|选中孔)',compact)
        and re.search(r'(?:孔深|深度)',compact)):
        from .dimensions import parse
        try:
            explicit=parse(text,task['target'])
            if explicit['operation']=='setDiameter':wanted=explicit
        except ValueError:
            pass
    # A non-diameter feature must never enter the annular batch planner.
    # Retain the full parsed request for a revision-bound individual review.
    if not wanted and not match and 'keepOtherDiameterMm' not in task:
        from .dimensions import parse
        try:
            feature = parse(text, task['target'])
        except ValueError:
            feature = None
        if feature and feature['operation'] != 'setDiameter':
            task['single'] = feature
            _reply(task, '已列入清单。此项需要单独预览，确认后才会保存。')
            return
    if wanted:
        _record(task, wanted)
    elif prior and (revision := _REVISE.fullmatch(compact)):
        # Only an exact absolute correction may inherit a confirmed scope.
        _record(task, _canonical(revision[1]))
    elif _BIGGER.fullmatch(compact):
        _suggest(task, [Decimal('0.5'), Decimal('1')])
    elif delta := _DELTA.fullmatch(compact):
        _suggest(task, [Decimal(delta[1])])
    elif any(word in text for word in ('太薄', '加固', '增厚', '强度', '加厚')):
        h = task['target']
        _reply(task, f'点选处是 Ø{h["diameterMm"]:g} mm、深 {h["depthMm"]:g} mm 的盲孔，尚无壁厚实测。'
                     '如果目标是加强筋，假设总厚度增加 1 mm，可保持中面向两侧各扩 0.5 mm，'
                     '或固定装配面向外扩 1 mm。需另测两侧空间及干涉。这里不能判定承载能力，'
                     '也不能用扩孔代替加固。当前仅提供建议，未生成修改。')
    else:
        _reply(task, '请重新说明绝对孔径、孔深与单孔范围，例如“直径改到 7 mm，孔深不变，只改这个孔”。'
                     '相对要求需明确基线和顺序。累计修改请换算为最终直径。')


def choose(task, token):
    selected = next((c for c in task['choices'] if c['id'] == token), None)
    if selected is None:
        raise ValueError('建议已失效或不属于此任务，请重新查看')
    task['choices'] = []
    _turn(task, 'user', '选择建议 · ' + selected['label'], acceptedChoice=token)
    _record(task, _canonical(f'{selected["diameterMm"]:.3f}'))


def reset(task, pick, target):
    _turn(task, 'user', '重新选择目标', previousTarget=task['target'], previousPick=task['pick'])
    task.update(pick=pick, target=target, choices=[], intent=None)
    task.pop('keepOtherDiameterMm', None)
    task.pop('single', None)
    _reply(task, '目标已更换，旧要求与建议仅供回看。请重新输入完整要求。')
