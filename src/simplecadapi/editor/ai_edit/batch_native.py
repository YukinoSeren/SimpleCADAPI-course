"""Independent, read-only geometry validation for a batch of parallel blind bores.

Model Python never enters this worker. The expected removal is constructed solely
from the baseline and the frozen user dimensions. Each intermediate model is
also checked against its predecessor, independently of the final comparison.
"""
from __future__ import annotations

from itertools import combinations
import math
from types import SimpleNamespace

import numpy as np

from . import acceptance
from .contract import digest
from .geometry import evidence, material as m, validation
from .geometry.evidence import _require


def _disjoint(descriptions):
    if not 1 <= len(descriptions) <= 4:
        raise ValueError('单批仅支持一个孔组的一至四个不同成员')
    for a, b in combinations(descriptions, 2):
        p, q = a['target'], b['target']
        if (p['occurrenceKey'] != q['occurrenceKey'] or p['definitionId'] != q['definitionId']
                or math.dist(p['axis'], q['axis']) > 1e-9):
            raise ValueError('未证明多个成员属于同一平行盲孔组')
        # Conservative even for disjoint depth intervals. Refuse tangency:
        # a zero-volume intersection is not a proof that two bores are separate.
        delta = np.subtract(q['entryMm'], p['entryMm'])
        gap = np.linalg.norm(np.cross(delta, p['axis'])) - (a['diameterMm'] + b['diameterMm']) / 2
        if not math.isfinite(gap) or gap <= m.LINEAR_MM:
            raise ValueError('空间冲突：孔组扩孔后相交、相切或间距无法证明')


def freeze(base, edits, version):
    if not 1 <= len(edits) <= 4:
        raise ValueError('超出批次验收范围')
    contracts = [acceptance.freeze(base, row['pick'], row['diameter'], model_version=version)
                 for row in edits]
    _disjoint([c.describe() for c in contracts])
    return contracts


def _find(scene, original):
    matches = [h for h in acceptance.blind_holes(scene)
               if h['occurrenceKey'] == original['occurrenceKey']
               and h['definitionId'] == original['definitionId'] and validation.at_entry(h, original)]
    if len(matches) != 1:
        raise ValueError('无法在重建后唯一找回原成员')
    return matches[0]


def _require_separate(regions):
    """Disallow overlapping material authorizations before calculating a sum.

    The feature rule still has to reject tangency and rule-specific clearance.
    Empty common volume alone is not sufficient for those checks.
    """
    for left, right in combinations(regions, 2):
        common = m._boolean(m.occ.BRepAlgoAPI_Common(), left, right)
        if not m.describe(common)['empty']:
            raise ValueError('空间冲突：多项的实际授权材料区域交叠')


def _combined(contracts):
    from simplecadapi._cpp.occt.BRep import BRep_Builder
    from simplecadapi._cpp.occt.TopoDS import TopoDS_Compound
    _require_separate([c._ring for c in contracts])
    base, *rest = contracts
    shape = TopoDS_Compound()
    builder = BRep_Builder()
    builder.MakeCompound(shape)
    for c in contracts:
        builder.Add(shape, c._ring)
    volume = math.fsum(c.volume for c in contracts)
    proof = m.describe(shape)
    if proof['solids'] != len(contracts) or abs(proof['volumeMm3'] - volume) > m.INTEGRAL_MM3:
        raise ValueError('合成理论移除区无法核实')
    return SimpleNamespace(target=base.target, diameter_mm=base.diameter_mm,
                           additional=[(c.target, c.diameter_mm) for c in rest],
                           _ring=shape, volume=volume)


def verify(base, scenes, contracts, *, step_dir):
    from .geometry.step import roundtrip

    descriptions = [c.describe() for c in contracts]
    _disjoint(descriptions)
    report = acceptance._report()
    final = scenes[-1]
    report.update(contracts=descriptions, stages=[], candidateBindingId=final.binding_id,
                  targetsAfter=[_find(final, c.target) for c in contracts])
    # Intermediate geometry is never passed on the strength of a dimension alone.
    # Re-find the next member and freeze against the actual predecessor and depth.
    prior = base
    for i, (scene, c) in enumerate(zip(scenes, contracts, strict=True)):
        if i:
            h = _find(prior, c.target)
            evidence._dimensions([c.target], [h], None, None, 'prior_member')
            c = acceptance.freeze(prior, h, c.diameter_mm, model_version=prior.binding_id)
        checked = acceptance.verify(c, scene)
        if not checked.get('ok'):
            raise ValueError(f'步骤 {i+1} 验收失败 {str(checked["errors"])[:120]}')
        acceptance.require_complete(checked, require_step=False)
        report['stages'].append(checked)
        prior = scene

    # Compare unified A and B again, including a fresh readback of actual STEP
    # files. No addition, member swap or equal-volume compensation is permitted.
    before = {part.key: part for part in contracts[0]._before}
    after = validation.snapshot(final)
    combined = _combined(contracts)
    validation.compare_parts(before, after, combined, report)
    if report['errors']:
        raise ValueError('合成材料或尺寸验收失败 ' + str(report['errors'])[:120])
    step = report['step'] = acceptance._report()
    roundtrip(before, after, combined, step_dir, step)
    acceptance._finish(step)
    report['errors'].extend('step:' + e for e in step['errors'])
    report['warnings'].append(m.PURPOSE_WARNING)
    acceptance._finish(report)
    require_complete(report, step_dir=step_dir)
    return report


def _link(prior, stage, label):
    """Keep the actual (not nominal) measurements and mass continuous."""
    for key, measures in prior['measurements'].items():
        evidence._dimensions(measures['after'], stage['measurements'][key]['before'],
                             None, None, label + '/' + key)
        for frame in ('local', 'assembly'):
            _require(prior['checks'][key][frame]['after'] == stage['checks'][key][frame]['before'],
                     label + '/' + frame)


def _check(report, step_dir):
    descriptions = report['contracts']
    _disjoint(descriptions)
    parts = descriptions[0]['parts']
    weighted, volumes, targets = [], [], []
    prior = None
    for c, target, stage in zip(descriptions, report['targetsAfter'], report['stages'], strict=True):
        _require(c['parts'] == parts and c['modelVersion'] == descriptions[0]['modelVersion'],
                 'common_baseline')
        # Validate each final wall against its own original single-bore contract.
        _, h, d, (center, volume) = evidence._bore_contract({
            'contract': c, 'targetAfter': target, 'candidateBindingId': report['candidateBindingId']})
        targets.append((h, d))
        volumes.append(volume)
        weighted.append(center * volume)
        acceptance.require_complete(stage, require_step=False)
        resolved = stage['contract']['target']
        _require(stage['contract']['diameterMm'] == d and resolved['occurrenceKey'] == h['occurrenceKey']
                 and resolved['definitionId'] == h['definitionId'], 'stage_target')
        evidence._dimensions([h], [resolved], None, None, 'stage_before')
        evidence._dimensions([target], [stage['targetAfter']], None, None, 'stage_after')
        if prior is None:
            _require(stage['contract'] == c, 'initial_contract')
        else:
            _require(resolved['bindingId'] == stage['contract']['modelVersion']
                     == prior['candidateBindingId'], 'stage_binding')
            _link(prior, stage, 'stage_link')
        prior = stage
    _require(prior['candidateBindingId'] == report['candidateBindingId'], 'final_binding')
    volume = math.fsum(volumes)
    ring = (np.sum(weighted, axis=0) / volume, volume)
    (h, d), *additional = targets
    step = report['step']
    for side in (report, step):
        evidence._geometry(side, parts, h, d, ring, additional=additional)
    for key in parts:
        for frame in ('local', 'assembly'):
            check = report['checks'][key][frame]
            _require(check['before'] == report['stages'][0]['checks'][key][frame]['before']
                     and check['after'] == prior['checks'][key][frame]['after'], 'endpoints')
    evidence._verify_files(step, parts, step_dir)
    evidence._serialization(step, parts)


def require_complete(report, *, step_dir=None):
    try:
        _check(report, step_dir)
    except (AttributeError, KeyError, IndexError, OSError, OverflowError, TypeError, RuntimeError) as exc:
        raise ValueError('incomplete_batch_evidence:' + type(exc).__name__) from exc


def inspect(base, model, comparison, scratch):
    from .native_worker import admitted
    live = comparison['identity']
    contracts = freeze(base, comparison['edits'], comparison['version'])
    if digest([c.describe() for c in contracts]) != comparison['contractDigest']:
        raise ValueError('批次合同与冻结条件不符')
    if len(comparison['intermediate']) != len(contracts) - 1:
        raise ValueError('缺少中间模型')
    scenes = []
    for i, packet in enumerate(comparison['intermediate']):
        intermediate = admitted(packet)
        scenes.append(intermediate.bind(f'stage-{i+1}-' + intermediate.digest, live))
    scenes.append(model.bind('candidate-' + model.digest, live))
    return verify(base, scenes, contracts, step_dir=scratch)
