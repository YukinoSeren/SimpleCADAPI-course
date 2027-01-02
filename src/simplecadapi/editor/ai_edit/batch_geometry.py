"""Deterministic L2 batches. No LLM, text splicing from a model or host execution."""
from __future__ import annotations

import ast
import difflib
import math
from pathlib import Path
from types import SimpleNamespace

from . import acceptance, batch_native, board, conflicts, gateway, isolation, pipeline, studio
from .contract import digest
from .native import SESSION
from . import explicit_batch
from .plan_guard import validate_candidate
from .provenance.history import validate_history
from .provenance.overrides import override_edits


def _operations(batch):
    graph = batch['graph']
    if (digest(batch['items']) != batch['itemsDigest']
            or digest(board.analyse(batch['items'])) != digest(graph)
            or not 1 <= len(graph['operations']) <= 4):
        raise ValueError('清单、初筛或修订证据不符')
    return graph['operations']


def _append(text, member, radius):
    """Render one prefix from already checked syntax. Never combine patches."""
    slots = [n.value for n in ast.walk(ast.parse(text)) if isinstance(n, ast.Assign)
             and len(n.targets) == 1 and isinstance(n.targets[0], ast.Name)
             and n.targets[0].id == '_sca_radius_mm']
    if len(slots) != 1:
        raise ValueError('成员半径表不唯一')
    raw = text.encode()
    for start, end, value in sorted(override_edits(raw, slots[0], member, radius), reverse=True):
        raw = raw[:start] + value.encode() + raw[end:]
    candidate = raw.decode()
    validate_candidate(text, candidate, member, radius)
    return candidate


def _prefixes(equivalent, bindings):
    """Re-render each intermediate version and the final file from the common baseline."""
    for count in range(1, len(bindings) + 1):
        text = equivalent
        expected = pipeline._overrides(ast.parse(equivalent), '_sca_radius_mm')
        for source in bindings[:count]:
            key, radius = source['memberKey'], source['radiusMm']
            text = _append(text, key, radius)
            expected[key] = radius
        old, new = ast.parse(equivalent), ast.parse(text)
        pipeline._overrides(old, '_sca_radius_mm')
        actual = pipeline._overrides(new, '_sca_radius_mm')
        if actual != expected or ast.dump(old) != ast.dump(new):
            raise ValueError('组合覆盖改变了未授权表达式')
        yield text


def _require_members(rows, bindings, operations, final):
    """Cross-check the real finished bores, including protected and pending members."""
    members = bindings[0]['members']
    key = bindings[0]['occurrenceKey']
    seen = set()
    for member in members:
        matches = [(i, h) for i, h in enumerate(rows[key]['after'])
                   if h['blind'] and math.dist(h['bottomMm'][:2], member['pointMm']) <= 1e-6]
        if len(matches) != 1 or matches[0][0] in seen:
            raise ValueError('无法证明成品与孔组成员一一对应')
        i, measured = matches[0]
        seen.add(i)
        if abs(measured['diameterMm'] - final[member['key']]) > 0.01:
            raise ValueError('成员末态直径不符')
        for source, op in zip(bindings, operations, strict=True):
            required = op['intent'].get('keepOtherDiameterMm')
            if (required is not None and member['key'] != source['memberKey']
                    and abs(required - measured['diameterMm']) > 0.01):
                raise ValueError('违反同组其余孔最终直径要求')


def _items(operations, bindings, report):
    return [dict(id=op['id'], ids=op['ids'], before=op['target'], after=after,
                 memberKey=source['memberKey'], diameterMm=op['intent']['diameterMm'],
                 toolLengthMm=source['toolLengthMm'], expectedVolumeMm3=c['expectedVolumeMm3'])
            for op, source, after, c in zip(operations, bindings, report['targetsAfter'],
                                            report['contracts'], strict=True)]


def verify(log, folder):
    """Repeat all evidence and file checks before publication and before commit."""
    try:
        _verify(log, folder)
    except (AttributeError, KeyError, IndexError, OSError, OverflowError, TypeError, RuntimeError) as exc:
        raise ValueError('批次验收证据不完整 ' + type(exc).__name__) from exc


def _verify(log, folder):
    batch = log['request']['batch']
    operations = _operations(batch)
    report = log['report']
    bindings = log['bindings']
    acceptance.require_complete(log['equivalence'], require_step=False)
    batch_native.require_complete(report, step_dir=folder)
    explicit=bindings[0]['level']=='L1'
    recheck = explicit_batch.inspect(operations,bindings,report['contracts']) if explicit else conflicts.recheck(operations, bindings)
    if (digest(report['contracts']) != log['contractDigest']
            or digest(batch) != report['batchDigest']
            or digest(recheck) != digest(report['recheck'])
            or digest(bindings) != report['bindingsDigest']
            or digest(_items(operations, bindings, report)) != digest(report['items'])):
        raise ValueError('批次、来源、操作或验收证据已变化')
    for op, source, c in zip(operations, bindings, report['contracts'], strict=True):
        validate_history(source, c['target'])
        if (c['modelVersion'] != log['baseRevision'] or digest(c['target']) != digest(op['target'])
                or c['diameterMm'] != op['intent']['diameterMm']):
            raise ValueError('合同与原始任务不符')
    for side in (report, report['step']):
        if explicit:
            explicit_batch.dimensions(side['measurements'][bindings[0]['occurrenceKey']]['after'],recheck['targets'])
        else:
            _require_members(side['measurements'], bindings, operations, recheck['finalDiameterMm'])
    key = bindings[0]['occurrenceKey']
    if report['measured'] != report['checks'][key]['local']['removed']['volumeMm3']:
        raise ValueError('移除量与材料验收不符')


def execute(files, entry, binding, live, request, stop, log, stage, folder, *, baseline):
    def active(label):
        gateway.active(stop)
        stage(label)

    def stats():
        record = {}
        log.setdefault('workers', []).append(record)
        return record

    operations = _operations(request)
    if digest(request) != digest(log['request']['batch']):
        raise ValueError('批次未冻结')
    if any(op['pick']['bindingId'] != binding.binding_id for op in operations):
        raise ValueError('旧定位不可生成批次')
    edits = [dict(pick=op['pick'], diameter=op['intent']['diameterMm']) for op in operations]
    identity = {k: live[k] for k in SESSION}
    version = log['baseRevision']
    active('从共同基线冻结独立合同及保留区')
    req = dict(op='freeze-batch', packet=baseline, bindingId=binding.binding_id,
               identity=identity, edits=edits, version=version)
    frozen = isolation.run(Path(__file__).with_name('contract_worker.py'), req,
                           cancel=stop, stats=log.setdefault('freezeWorker', {}))
    if 'failure' in frozen:
        raise ValueError(frozen['failure'])
    descriptions = frozen['contracts']
    if frozen['input'] != digest(req) or any(
            c['modelVersion'] != version or digest(c['target']) != digest(op['target'])
            or c['diameterMm'] != op['intent']['diameterMm']
            for op, c in zip(operations, descriptions, strict=True)):
        raise ValueError('合同、定位或尺寸不符')
    log['contractDigest'] = digest(descriptions)
    active('追溯各次布尔切削、成员及共同读取者')
    changes = [dict(target=c['target'], diameterMm=c['diameterMm']) for c in descriptions]
    result = isolation.run(studio.WORKER, dict(op='plan-batch', entry=entry, edits=changes),
                           files=files, cancel=stop, stats=stats())
    if 'failure' in result:
        raise ValueError(result['failure'])
    plans = result['plans']
    for c, plan in zip(descriptions, plans, strict=True):
        contract = SimpleNamespace(target=c['target'], diameter_mm=c['diameterMm'])
        if plan.get('level')=='L1':
            from .plate import review
            review(files,plan,contract.target,contract.diameter_mm)
        else:
            pipeline.review_plan(files, plan, contract)
    bindings = log['bindings'] = [plan['binding'] for plan in plans]
    active('复筛真实读写集、共享声明、几何区域与最终约束')
    explicit=all(b['level']=='L1' for b in bindings)
    if not explicit and any(b['level']!='L2' for b in bindings):
        raise ValueError('混合独立参数与共享孔组必须分别处理')
    recheck = explicit_batch.inspect(operations,bindings,descriptions) if explicit else conflicts.recheck(operations, bindings)
    path, equivalent = plans[0]['path'], plans[0]['equivalent']
    if any(p['path'] != path or p['equivalent'] != equivalent for p in plans):
        raise ValueError('多个方案未对应同一等价重构')
    log.update(level='L1' if explicit else 'L2', path=path, planning='local_deterministic', recheck=recheck)
    inputs = dict(before=baseline, pick=edits[0]['pick'], identity=identity)
    active('单独重建并核实等价重构')
    _, test = studio.rebuild({**files, path: equivalent.encode()}, entry, stop, stats(),
                             comparison=dict(inputs, kind='equivalent'))
    acceptance.require_complete(test, require_step=False)
    log['equivalence'] = test
    prefixes = list((explicit_batch.prefixes if explicit else _prefixes)(equivalent, bindings))
    packets = []
    chain = log['prefixes'] = []
    for i, text in enumerate(prefixes[:-1]):
        active(f'隔离重建中间版本 {i+1}/{len(prefixes)}')
        packet = studio.snapshot_packet({**files, path: text.encode()}, entry, stop, stats())
        packets.append(packet)
        chain.append(dict(id=operations[i]['id'], source=digest(text.encode()),
                          model=packet['revision']['model_revision'], packet=digest(packet)))

    active('从基线联合生成末态，核验每步、整体差体、装配及 STEP')
    final = prefixes[-1]
    log['patch'] = ''.join(difflib.unified_diff(files[path].decode().splitlines(True),
                                               final.splitlines(True), fromfile=path, tofile=path, n=2))
    comparison = dict(inputs, kind='batch', edits=edits, version=version,
                      contractDigest=log['contractDigest'], intermediate=packets)
    model, report = studio.rebuild({**files, path: final.encode()}, entry, stop, stats(),
                                   folder=folder, comparison=comparison)
    gateway.active(stop)
    log['report'] = report
    report.update(items=_items(operations, bindings, report), recheck=recheck,
                  batchDigest=digest(request), bindingsDigest=digest(bindings),
                  measured=report['checks'][bindings[0]['occurrenceKey']]['local']['removed']['volumeMm3'])
    verify(log, folder)
    return model, {path: final.encode()}
