"""P1 acceptance. Freeze the reviewed intent and actual stock before planning any edit."""
from __future__ import annotations

from dataclasses import dataclass
import json
import math
from pathlib import Path

from simplecadapi.scene.preview import SceneBinding
from .geometry import material as m
from .geometry.evidence import require_complete
from .geometry.holes import blind_holes, inspect_shape, resolve_target
from .geometry.validation import Part, at_entry, compare_parts, snapshot


@dataclass(frozen=True)
class AcceptanceContract:
    _description: str
    _before: tuple[Part, ...]
    _ring: object
    diameter_mm: float
    volume: float

    def describe(self) -> dict:
        return json.loads(self._description)

    @property
    def target(self) -> dict:
        return self.describe()['target']


def freeze(binding: SceneBinding, pick: dict, diameter_mm: float, *, model_version='') -> AcceptanceContract:
    h = resolve_target(binding, pick)
    if (type(diameter_mm) not in (int, float) or not math.isfinite(diameter_mm)
            or diameter_mm <= h['diameterMm'] + m.LINEAR_MM):
        raise ValueError('unsupported_diameter: 仅支持可明确测量的盲孔扩径')
    parts = snapshot(binding)
    part = parts[h['occurrenceKey']]
    if sum(p.definition == part.definition for p in parts.values()) != 1:
        raise ValueError('shared_definition: 所选零件有多个实例，单件修改需要拆分定义')
    ring, ideal, proof = m.expected_ring(part.shape, h, diameter_mm)
    description = {
        'rule': 'one-flat-blind-bore-enlargement-1', 'modelVersion': model_version,
        'target': h, 'diameterMm': diameter_mm, 'depthMm': h['depthMm'],
        'expectedVolumeMm3': ideal, 'allowedAddition': 'empty', 'allowedRemoval': 'exactAnnulus',
        'unit': 'mm', 'limits': dict(dimensionMm=m.LINEAR_MM, volumeMm3=m.INTEGRAL_MM3,
                                    emptyMm3=m.EMPTY_MM3, kernelMm=m.MAX_KERNEL_MM),
        'proof': proof,
        'parts': {key: dict(definitionId=p.definition, matrix=p.matrix,
                            measurements=inspect_shape(p.shape), protected=key != part.key)
                  for key, p in parts.items()},
    }
    return AcceptanceContract(json.dumps(description, allow_nan=False), tuple(parts.values()),
                              ring, float(diameter_mm), ideal)


def _report():
    return {'ok': False, 'status': 'unverified', 'errors': [], 'warnings': [],
            'checks': {}, 'measurements': {}}


def _finish(report):
    if report.get('geometryComplete') is not True:
        return _unknown(report, ValueError('incomplete_geometry_results'))
    if not m.WARNINGS_VISIBLE:
        report['warnings'].append(m.KERNEL_WARNING)
    report['ok'] = not report['errors']
    report['status'] = ('warning' if report['warnings'] else 'pass') if report['ok'] else 'failed'
    return report


def _unknown(report, exc):
    report.update(ok=False, status='unverified', geometryComplete=False)
    report['errors'].append(f'unverified:{type(exc).__name__}:' +
                            (str(exc)[:180] if isinstance(exc, ValueError) else '原生验收未完成'))
    return report


def _publish(report, *, step_dir=None):
    _finish(report)
    if report['ok']:
        # Success requires complete evidence. A producer flag alone is insufficient.
        require_complete(report, require_step=step_dir is not None, step_dir=step_dir)
    return report


def equivalent(before: SceneBinding, after: SceneBinding) -> dict:
    report = _report()
    try:
        base = snapshot(before)
        report['equivalenceBaseline'] = {
            key: dict(definitionId=p.definition, matrix=p.matrix, protected=True,
                      measurements=inspect_shape(p.shape)) for key, p in base.items()
        }
        compare_parts(base, snapshot(after), None, report)
        return _publish(report)
    except Exception as exc:
        return _unknown(report, exc)


verify_equivalent = equivalent


def verify(contract: AcceptanceContract, candidate: SceneBinding, *, step_dir: Path | None = None, timings=None) -> dict:
    from time import perf_counter
    started=perf_counter()
    report = _report()
    try:
        if not isinstance(contract, AcceptanceContract):
            raise ValueError('missing_contract')
        report['contract'] = contract.describe()
        before = {p.key: p for p in contract._before}
        after = snapshot(candidate)
        report['candidateBindingId'] = candidate.binding_id
        compare_parts(before, after, contract, report)
        if timings is not None:timings['partsAndBooleanSeconds']=perf_counter()-started
        h = contract.target
        destination = getattr(contract, "target_after_location", h)
        found = [row for row in blind_holes(candidate)
                 if row['occurrenceKey'] == h['occurrenceKey'] and at_entry(row, destination)]
        if len(found) == 1:
            report['targetAfter'] = found[0]
        else:
            report['errors'].append('target_not_unique')
        if step_dir is not None and not report['errors']:
            from .geometry.step import roundtrip
            step = report['step'] = _report()
            started=perf_counter()
            roundtrip(before, after, contract, Path(step_dir), step)
            if timings is not None:timings['stepSeconds']=perf_counter()-started
            if (len(step.get('files', {})) != 2 * (len(before) + 1)
                    or len(step.get('serialization', {})) != 4 * len(before)
                    or step.get('geometryComplete') is not True):
                raise ValueError('incomplete_step_results')
            _finish(step)
            report['errors'].extend('step:' + e for e in step['errors'])
        report['warnings'].append(m.PURPOSE_WARNING)
        return _publish(report, step_dir=step_dir)
    except Exception as exc:
        return _unknown(report, exc)
