"""Snapshot once. Re-find features by geometry, never by the other side's topology tokens."""
from __future__ import annotations

from dataclasses import dataclass
import math
import numpy as np

from simplecadapi._cpp import _occt as occ
from . import material as m
from .holes import inspect_shape, require_scene


@dataclass(frozen=True)
class Part:
    key: str
    definition: str
    matrix: tuple
    shape: occ.TopoDS_Shape

    @property
    def world(self):
        return m.placed(self.shape, self.matrix)


def snapshot(scene):
    require_scene(scene)
    parts = {}
    for key, obj in scene.occurrences.items():
        if obj.kind not in ('assembly-occurrence', 'part-root') or obj.occurrence_key != key:
            raise ValueError('unsupported_occurrence')
        matrix = tuple(map(tuple, m.validated_matrix(obj.matrix).tolist()))
        shape = occ.BRepBuilderAPI_Copy(obj.shape).Shape()
        m.describe(shape, single=True)
        parts[key] = Part(key, obj.definition_id, matrix, shape)
    return parts


def at_entry(row, h):
    return (row['blind'] and math.dist(row['entryMm'], h['entryMm']) <= m.LINEAR_MM
            and math.dist(row['axis'], h['axis']) <= 1e-7)


def _same_segment(row, old):
    if row['blind'] != old['blind']:
        return False
    if row['blind']:
        return at_entry(row, old)
    a, b = old['startMm'], old['endMm']
    p, q = row['startMm'], row['endMm']
    return min(max(math.dist(p, a), math.dist(q, b)), max(math.dist(p, b), math.dist(q, a))) <= m.LINEAR_MM


def compare_dimensions(before, after, target, diameter, errors, label, *, additional=(), depth_mm=None):
    if depth_mm is not None and (target is None or additional or not _number(depth_mm) or depth_mm <= 0):
        raise ValueError('ambiguous_depth_target:' + label)
    for rows in (before, after):
        if type(rows) is not list:
            raise ValueError('incomplete_segments:' + label)
        for row in rows:
            if (type(row) is not dict or type(row.get('blind')) is not bool
                    or not all(_number(row.get(k)) and row[k] > 0 for k in ('diameterMm', 'depthMm'))
                    or not all(_point(row.get(k)) for k in ('startMm', 'endMm'))
                    or abs(math.dist(row['startMm'], row['endMm'])-row['depthMm']) > m.LINEAR_MM):
                raise ValueError('invalid_segment:' + label)
            if row['blind'] and (not all(_point(row.get(k)) for k in ('entryMm', 'bottomMm', 'axis'))
                    or abs(math.hypot(*row['axis'])-1) > 1e-7
                    or math.dist(np.asarray(row['entryMm']) + np.asarray(row['axis'])*row['depthMm'],
                                 row['bottomMm']) > m.LINEAR_MM
                    or row.get('materialSide') != 'outside' or row.get('entryBoundary') != 'inner'
                    or row.get('bottomBoundary') != 'disk'):
                raise ValueError('invalid_blind_segment:' + label)
            if row['blind']:
                a, b = row['startMm'], row['endMm']
                p, q = row['entryMm'], row['bottomMm']
                if min(max(math.dist(a,p), math.dist(b,q)), max(math.dist(a,q), math.dist(b,p))) > 1e-6:
                    raise ValueError('mismatched_axis_ends:' + label)
    if len(before) != len(after):
        errors.append('segment_count:' + label)
    # Only explicit, independent edits can change a diameter. Every
    # baseline target must be found once and match exactly one candidate.
    requested = [] if target is None else [(target, diameter), *additional]
    found = []
    matches = set()
    for old in before:
        indexes = [i for i, (h, _) in enumerate(requested) if at_entry(old, h)]
        if len(indexes) > 1:
            raise ValueError('ambiguous_target:' + label)
        selected = bool(indexes)
        name = 'target' if selected else 'protected'
        location = f"{label}@{old['startMm']}"
        ids = [i for i, row in enumerate(after) if _same_segment(row, old)]
        if len(ids) != 1 or ids[0] in matches:
            errors.append(f'{name}_unresolved:{location}')
            continue
        i = ids[0]
        matches.add(i)
        new = after[i]
        desired = requested[indexes[0]][1] if selected else old['diameterMm']
        if abs(new['diameterMm']-desired) > m.LINEAR_MM:
            errors.append(f"{name}_diameter:{location}:{new['diameterMm']}!={desired}")
        desired_depth = depth_mm if selected and depth_mm is not None else old['depthMm']
        if abs(new['depthMm']-desired_depth) > m.LINEAR_MM:
            errors.append(f"{name}_depth:{location}:{new['depthMm']}!={desired_depth}")
        if selected:
            found.extend(indexes)
    if sorted(found) != list(range(len(requested))):
        errors.append('target_unverified:' + label)


def _number(value):
    # bool is an int subclass, but neither truth value is a numerical measurement.
    return type(value) in (int, float) and math.isfinite(value)


def _point(value):
    return type(value) is list and len(value) == 3 and all(map(_number, value))


def _valid_shape(row, *, cut):
    if type(row) is not dict or row.get('valid') is not True:
        return False
    if cut and (row.get('done') is not True or row.get('warningChannel') is not m.WARNINGS_VISIBLE):
        return False
    count, volume = row.get('solids'), row.get('volumeMm3')
    pieces = row.get('components')
    if (type(count) is not int or count < 0 or not _number(volume)
            or type(pieces) is not list or len(pieces) != count):
        return False
    if count == 0:
        return (cut and row.get('empty') is True and abs(volume) < m.EMPTY_MM3
                and 'centroidMm' in row and row['centroidMm'] is None)
    tol = row.get('maxToleranceMm')
    if ((not cut and count != 1) or row.get('empty') is not False or volume <= 0
            or not _point(row.get('centroidMm')) or not _number(tol) or not 0 < tol <= m.MAX_KERNEL_MM):
        return False
    for piece in pieces:
        if (type(piece) is not dict or not _number(piece.get('volumeMm3')) or piece['volumeMm3'] <= 0
                or not _point(piece.get('centroidMm')) or type(piece.get('boundsMm')) is not dict):
            return False
        bounds = piece['boundsMm']
        if not all(_point(bounds.get(k)) for k in ('min', 'max', 'size', 'center')):
            return False
        low, high = bounds['min'], bounds['max']
        if (not _number(bounds.get('diagonal'))
                or abs(math.dist(low, high) - bounds['diagonal']) > 1e-6
                or any(a > b or abs(b - a - size) > 1e-6 or abs((a+b)/2 - center) > 1e-6
                       or not a - tol <= point <= b + tol
                       for a, b, size, center, point in zip(low, high, bounds['size'], bounds['center'],
                                                            piece['centroidMm']))):
            return False
    if count == 1 and math.dist(row['centroidMm'], pieces[0]['centroidMm']) > 1e-6:
        return False
    return math.isclose(volume, sum(p['volumeMm3'] for p in pieces),
                        rel_tol=1e-9, abs_tol=m.INTEGRAL_MM3)


def material_passes(values, expected, label, *, solids=1, adding=False, fill=None):
    """Verify all fields from a comparison, both at production and at consumption."""
    if type(values) is not dict:
        raise ValueError('incomplete_material:' + label)
    for field in ('before', 'after', 'removed', 'added'):
        if not _valid_shape(values.get(field), cut=field in ('removed', 'added')):
            raise ValueError(f'unverified_check:{label}/{field}')
    a, b = values['before'], values['after']
    r, g = values['removed'], values['added']
    balance = values.get('balance')
    delta = a['volumeMm3'] - b['volumeMm3']
    error = abs(delta - (r['volumeMm3'] - g['volumeMm3']))
    limit = max(m.INTEGRAL_MM3, max(a['volumeMm3'], b['volumeMm3']) * 1e-9)
    measured = dict(globalDeltaMm3=delta, errorMm3=error, limitMm3=limit, adaptiveEps=1e-11)
    if (type(balance) is not dict or not _number(balance.get('defaultQuadratureDeltaMm3'))
            or any(not _number(balance.get(k)) or balance[k] != v for k, v in measured.items())):
        raise ValueError(f'unverified_check:{label}/balance')
    if b['maxToleranceMm'] > max(1e-6, 2*a['maxToleranceMm']):
        raise ValueError(f'unverified_check:{label}/tolerance')
    # Keep known geometry failures, but never infer success from a missing violation.
    if adding and expected is None:
        raise ValueError('missing_addition_contract:' + label)
    if fill is not None:
        if adding or expected is None or solids != 1:
            raise ValueError('ambiguous_material_contract:' + label)
        passes = error <= limit and _delta_passes(values, g, fill, label, 1, True)
    else:
        passes = error <= limit and (r['empty'] if adding else g['empty'])
    delta = g if adding else r
    if expected is None:
        return passes and r['empty']
    return passes and _delta_passes(values, delta, expected, label, solids, adding)


def _delta_passes(values, delta, expected, label, solids, adding):
    if delta['empty']:
        return False
    center, ideal = expected
    passes = (delta['solids'] == solids and abs(delta['volumeMm3']-ideal) <= m.INTEGRAL_MM3
              and math.dist(delta['centroidMm'], center) <= m.LINEAR_MM)
    fields = ('addedOutsideExpected', 'expectedNotAdded') if adding else ('removedOutsideExpected', 'expectedNotRemoved')
    for field in fields:
        if not _valid_shape(values.get(field), cut=True):
            raise ValueError(f'unverified_check:{label}/{field}')
        passes = passes and values[field]['empty']
    return passes


def compare_material(first, second, expected, report, errors, label, *, solids=1, adding=False, fill=None):
    """Validate actual results before publishing them, including the per-file STEP checks."""
    values, violations = {}, []
    if adding or fill is not None:
        m.compare(first, second, expected, values, violations, label, solids=solids, adding=adding, fill=fill)
    else:
        m.compare(first, second, expected, values, violations, label, solids=solids)
    expectation = None if expected is None else (m.mass(expected[0])[1], expected[1])
    addition = None if fill is None else (m.mass(fill[0])[1], fill[1])
    if not material_passes(values, expectation, label, solids=solids, adding=adding, fill=addition) and not violations:
        raise ValueError(f'unverified_check:{label}/inconsistent_verdict')
    errors.extend(violations)
    report.update(values)


def compare_parts(before, after, contract, report, *, world_shapes=None):
    errors = report['errors']
    if set(before) != set(after) or not before:
        raise ValueError('occurrences_changed')
    h = contract.target if contract is not None else None
    if h and h['occurrenceKey'] not in before:
        raise ValueError('target_missing')
    for key, part in before.items():
        other = after[key]
        if part.definition != other.definition:
            errors.append('definition_changed:' + key)
        if not np.allclose(part.matrix, other.matrix, rtol=0, atol=1e-9):
            errors.append('placement_changed:' + key)
        measured = {'before': inspect_shape(part.shape), 'after': inspect_shape(other.shape)}
        report['measurements'][key] = measured
        selected = h and key == h['occurrenceKey']
        additional = getattr(contract, 'additional', ()) if selected else ()
        solids = getattr(contract, 'delta_solids', 1 + len(additional)) if selected else 1
        depth = getattr(contract, 'depth_mm', None) if selected else None
        adding = getattr(contract, 'adding', False) if selected else False
        fill = None
        if selected and hasattr(contract, 'extra_hole'):
            compare_dimensions([*measured['before'], contract.extra_hole], measured['after'],
                               None, None, errors, key)
        elif selected and hasattr(contract, 'corner_geometry'):
            from .fillet import inspect_fillet
            inspect_fillet(part.shape, other.shape, measured, contract.corner_geometry)
            compare_dimensions(measured['before'], measured['after'], None, None, errors, key)
        elif selected and hasattr(contract, 'rib_before'):
            from .rib import inspect_rib
            inspect_rib(part.shape, other.shape, measured, contract.rib_before, contract.rib_after)
            compare_dimensions(measured['before'], measured['after'], None, None, errors, key)
        elif selected and hasattr(contract, 'slot_before'):
            from .slot import inspect_slot
            inspect_slot(part.shape, other.shape, measured, contract.slot_before, contract.slot_after)
            compare_dimensions(measured['before'], measured['after'], None, None, errors, key)
        elif selected and hasattr(contract, 'offset_mm'):
            from .move import moved_segments
            compare_dimensions(moved_segments(measured['before'], h, contract.offset_mm),
                               measured['after'], None, None, errors, key)
            fill = (contract.fill, contract.volume)
        elif selected and hasattr(contract, 'delta_mm'):
            from .thickness import shift_segments
            compare_dimensions(shift_segments(measured['before'], contract.delta_mm),
                               measured['after'], None, None, errors, key)
        else:
            compare_dimensions(measured['before'], measured['after'], h if selected else None,
                               contract.diameter_mm if selected else None, errors, key, additional=additional,
                               depth_mm=depth)
        checks = report['checks'][key] = {
            'definitionId': part.definition, 'placementBefore': part.matrix, 'placementAfter': other.matrix,
            'local': {}, 'assembly': {},
        }
        ring = (contract._ring, contract.volume) if selected else None
        compare_material(part.shape, other.shape, ring, checks['local'], errors, key+'/local',
                         solids=solids, adding=adding, fill=fill)
        if world_shapes is None:
            wa, wb = part.world, other.world
        else:
            wa, wb = world_shapes[0][key], world_shapes[1][key]
        if selected:
            ring = (m.placed(contract._ring, part.matrix), contract.volume)
        if fill is not None:
            fill = (m.placed(contract.fill, part.matrix), contract.volume)
        compare_material(wa, wb, ring, checks['assembly'], errors, key+'/assembly', solids=solids,
                         adding=adding, fill=fill)
        if not checks['local'] or not checks['assembly']:
            raise ValueError('incomplete_material:' + key)
    if set(report['checks']) != set(before) or set(report['measurements']) != set(before):
        raise ValueError('incomplete_occurrences')
    report['geometryComplete'] = True
