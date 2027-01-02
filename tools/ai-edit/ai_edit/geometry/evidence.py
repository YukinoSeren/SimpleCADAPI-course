"""Recheck a successful report against its frozen requirements, including STEP evidence."""
from __future__ import annotations

import hashlib
import math
from pathlib import Path
import re

import numpy as np

from . import material as m
from .validation import _number, _point, _valid_shape, compare_dimensions, material_passes


def _require(condition, name):
    if not condition:
        raise ValueError('incomplete_evidence:' + name)


def _require_success(report):
    _require(report.get('ok') is True and report.get('geometryComplete') is True
             and report.get('errors') == [] and type(report.get('warnings')) is list
             and report.get('status') == ('warning' if report['warnings'] else 'pass'), 'verdict')
    _require(all(isinstance(w, str) and w for w in report['warnings'])
             and (m.WARNINGS_VISIBLE or m.KERNEL_WARNING in report['warnings'])
             and ('contract' not in report or m.PURPOSE_WARNING in report['warnings']), 'warnings')


def _bound_hole(hole, matrix):
    _require(all(isinstance(hole[k], str) and hole[k] for k in
                 ('bindingId','definitionBindingKey','definitionId','occurrenceKey')), 'identity')
    _require(re.fullmatch('face_[0-9]+', hole['wallToken'])
             and re.fullmatch('edge_[0-9]+', hole['rimToken'])
             and re.fullmatch('edge_[0-9]+', hole['bottomToken'])
             and hole['rimToken'] != hole['bottomToken']
             and ((hole['kind'] == 'face' and hole['topologyToken'] == hole['wallToken'])
                  or (hole['kind'] == 'edge' and hole['topologyToken'] in
                      (hole['rimToken'], hole['bottomToken']))), 'topology')
    for local, world in [('entryMm','assemblyEntryMm'), ('bottomMm','assemblyBottomMm')]:
        _require(_point(hole[local]) and _point(hole[world])
                 and math.dist(matrix[:3,:3] @ hole[local] + matrix[:3,3], hole[world]) <= 1e-6,
                 'instance_position/' + world)


def _dimensions(before, after, target, diameter, label, *, additional=(), depth_mm=None):
    errors = []
    compare_dimensions(before, after, target, diameter, errors, label, additional=additional, depth_mm=depth_mm)
    _require(not errors, 'measurements/' + label)


def _bore_contract(report):
    contract = report['contract']
    h, d = contract['target'], contract['diameterMm']
    _require(contract['rule'] == 'one-flat-blind-bore-enlargement-1'
             and contract['allowedRemoval'] == 'exactAnnulus' and contract['allowedAddition'] == 'empty'
             and contract['unit'] == 'mm' and contract['depthMm'] == h['depthMm']
             and h['blind'] is True and _number(d) and d > h['diameterMm'] + m.LINEAR_MM, 'contract')
    expected_limits = dict(dimensionMm=m.LINEAR_MM, volumeMm3=m.INTEGRAL_MM3,
                           emptyMm3=m.EMPTY_MM3, kernelMm=m.MAX_KERNEL_MM)
    _require(contract['limits'] == expected_limits, 'limits')
    target_part = contract['parts'][h['occurrenceKey']]
    _require(h['definitionId'] == target_part['definitionId'] and report['candidateBindingId'], 'target')
    result = report['targetAfter']
    matrix = m.validated_matrix(target_part['matrix'])
    for item in (h, result):
        _bound_hole(item, matrix)
    _require(result['occurrenceKey'] == h['occurrenceKey'] and result['definitionId'] == h['definitionId']
             and result['bindingId'] == report['candidateBindingId'], 'target_binding')
    _dimensions([h], [result], h, d, 'targetAfter')
    volume = math.pi * (d**2 - h['diameterMm']**2) * h['depthMm'] / 4
    center = (np.asarray(h['entryMm']) + h['bottomMm']) / 2
    proof = contract['proof']
    ring, outside = proof['expectedRing'], proof['ringOutsideStock']
    _require(_valid_shape(ring, cut=True) and ring['solids'] == 1
             and abs(ring['volumeMm3'] - volume) <= m.INTEGRAL_MM3
             and abs(contract['expectedVolumeMm3'] - volume) <= m.INTEGRAL_MM3
             and math.dist(ring['centroidMm'], center) <= m.LINEAR_MM
             and _valid_shape(outside, cut=True) and outside['empty'], 'ring')
    return contract['parts'], h, d, (center, volume)


def _geometry(report, parts, target, diameter, ring, *, additional=(), depth_mm=None, adding=False,
              shift_z=None, solids=None, offset=None, fill=None, extra_hole=None, slot_change=None,
              rib_change=None, fillet=None):
    _require_success(report)
    _require(type(parts) is dict and parts and set(report['checks']) == set(report['measurements'])
             == set(parts), 'parts')
    for key, frozen in parts.items():
        check, measured = report['checks'][key], report['measurements'][key]
        selected = target is not None and key == target['occurrenceKey']
        _require(frozen['protected'] is (not selected)
                 and frozen['definitionId'] == check['definitionId'], key)
        matrix = m.validated_matrix(frozen['matrix'])
        for name in ('placementBefore', 'placementAfter'):
            _require(np.allclose(m.validated_matrix(check[name]), matrix, rtol=0, atol=1e-9), key+'/'+name)
        # Never compare only two fresh enumerations. The same face may be absent from both.
        _dimensions(frozen['measurements'], measured['before'], None, None, key+'/before')
        if selected and extra_hole is not None:
            _dimensions([*frozen['measurements'], extra_hole], measured['after'], None, None, key+'/after')
        elif selected and fillet is not None:
            from .fillet import check_fillet
            check_fillet(measured, fillet)
            _dimensions(frozen['measurements'], measured['after'], None, None, key+'/after')
        elif selected and rib_change is not None:
            from .rib import check_rib
            check_rib(measured, *rib_change)
            _dimensions(frozen['measurements'], measured['after'], None, None, key+'/after')
        elif selected and slot_change is not None:
            from .slot import check_slot
            check_slot(measured, *slot_change)
            _dimensions(frozen['measurements'], measured['after'], None, None, key+'/after')
        elif selected and offset is not None:
            from .move import moved_segments
            _dimensions(moved_segments(frozen['measurements'], target, offset), measured['after'],
                        None, None, key+'/after')
        elif selected and shift_z is not None:
            from .thickness import shift_segments
            _dimensions(shift_segments(frozen['measurements'], shift_z), measured['after'],
                        None, None, key+'/after')
        else:
            _dimensions(frozen['measurements'], measured['after'], target if selected else None,
                        diameter, key+'/after', additional=additional if selected else (),
                        depth_mm=depth_mm if selected else None)
        for frame in ('local', 'assembly'):
            expected = None
            addition = None
            if selected:
                center, volume = ring
                if frame == 'assembly':
                    center = matrix[:3, :3] @ center + matrix[:3, 3]
                expected = (center, volume)
                if fill is not None:
                    added_center, added_volume = fill
                    if frame == 'assembly':
                        added_center = matrix[:3, :3] @ added_center + matrix[:3, 3]
                    addition = (added_center, added_volume)
            label = key+'/'+frame
            _require(material_passes(check[frame], expected, label, solids=solids or 1+len(additional),
                                     adding=adding if selected else False, fill=addition), label)


def _verify_files(step, parts, step_dir):
    files = step['files']
    names = set()
    for side in ('before', 'after'):
        assembly = side + '-assembly.step'
        names.add(assembly)
        members = []
        for i in range(1, len(parts)+1):
            name = f'{side}-part-{i}.step'
            names.add(name)
            members.append(files[name]['occurrenceKey'])
        _require(set(members) == set(parts), 'step_parts')
    _require(set(files) == names, 'step_files')
    if step_dir is not None:
        # Read only a generated direct child of the caller's trusted job directory.
        folder = Path(step['directory'])
        _require(re.fullmatch(r'step-[A-Za-z0-9_-]+', folder.name)
                 and folder.parent.resolve(strict=True) == Path(step_dir).resolve(strict=True)
                 and folder.resolve(strict=True) == Path(step_dir).resolve(strict=True) / folder.name
                 and set(p.name for p in folder.iterdir()) == names, 'step_directory')
    for name, row in files.items():
        count = len(parts) if name.endswith('-assembly.step') else 1
        _require(type(row['solids']) is int and row['solids'] == count
                 and type(row['bytes']) is int and row['bytes'] > 0
                 and re.fullmatch('[0-9a-f]{64}', row['sha256']), 'step_file/' + name)
        if step_dir is not None:
            path = folder / name
            _require(path.is_file() and not path.is_symlink() and path.stat().st_size == row['bytes'],
                     'step_size/' + name)
            with path.open('rb') as stream:
                _require(hashlib.file_digest(stream, 'sha256').hexdigest() == row['sha256'],
                         'step_digest/' + name)


def _serialization(step, parts):
    records = step['serialization']
    required = {f'{side}/{frame}/{key}' for side in ('before', 'after')
                for frame in ('local', 'assembly') for key in parts}
    _require(step['volumeRelativeLimit'] == 1e-7 and step['centroidLimitMm'] == 1e-6
             and set(records) == required, 'serialization')
    for label, row in records.items():
        _require(material_passes(row, None, label), label)
        original, restored = row['before'], row['after']
        delta = restored['volumeMm3'] - original['volumeMm3']
        shift = math.dist(restored['centroidMm'], original['centroidMm'])
        _require(_number(row['volumeDeltaMm3']) and _number(row['centroidErrorMm'])
                 and abs(delta) <= 1e-7 * original['volumeMm3'] and shift <= 1e-6
                 and row['volumeDeltaMm3'] == delta and row['centroidErrorMm'] == shift, label)


def require_complete(report: dict, *, require_step: bool = True, step_dir: Path | None = None) -> None:
    """Raise ValueError on incomplete or inconsistent evidence, including after JSON transport."""
    try:
        options = {}
        if report.get('contract', {}).get('rule') == 'one-vertical-corner-1':
            from .fillet import fillet_contract
            parts, target, diameter, ring, options = fillet_contract(report)
        elif report.get('contract', {}).get('rule') == 'one-centered-rib-1':
            from .rib import rib_contract
            parts, target, diameter, ring, options = rib_contract(report)
        elif report.get('contract', {}).get('rule') == 'new-top-blind-bore-1':
            from .drill import drill_contract
            parts, target, diameter, ring, options = drill_contract(report)
        elif report.get('contract', {}).get('rule') == 'one-rectangular-through-slot-1':
            from .slot import slot_contract
            parts, target, diameter, ring, options = slot_contract(report)
        elif report.get('contract', {}).get('rule') == 'move-one-flat-blind-bore-1':
            from .move import move_contract
            parts, target, diameter, ring, options = move_contract(report)
        elif report.get('contract', {}).get('rule') == 'fixed-datum-prismatic-plate-1':
            from .thickness import thickness_contract
            parts, target, diameter, ring, options = thickness_contract(report)
        elif report.get('contract', {}).get('rule') == 'one-flat-blind-depth-1':
            from .depth import depth_contract
            parts, target, diameter, ring, options = depth_contract(report)
        elif 'contract' in report:
            parts, target, diameter, ring = _bore_contract(report)
        else:
            _require(not require_step and 'step' not in report, 'missing_contract')
            parts, target, diameter, ring = report['equivalenceBaseline'], None, None, None
        _geometry(report, parts, target, diameter, ring, **options)
        if require_step or 'step' in report:
            step = report['step']
            _geometry(step, parts, target, diameter, ring, **options)
            _verify_files(step, parts, step_dir)
            _serialization(step, parts)
    except ValueError:
        raise
    except (AttributeError, KeyError, IndexError, OSError, OverflowError, TypeError, RuntimeError) as exc:
        raise ValueError('incomplete_evidence:' + type(exc).__name__) from exc
