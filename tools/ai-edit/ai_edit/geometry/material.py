"""Non-destructive OCCT difference with typed empty, invalid and non-empty outcomes."""
from __future__ import annotations

import math
import numpy as np

from simplecadapi._cpp import _occt as occ
from simplecadapi.inspect.brep.diagnostics import _mapped_shapes, _shape_list
from simplecadapi.inspect.brep.io import measure_shape_mass_rtuple
from simplecadapi.inspect.brep.model import _bounding_box

EMPTY_MM3 = 1e-7
INTEGRAL_MM3 = 1e-6
LINEAR_MM = 0.01
MAX_KERNEL_MM = 1e-4
WARNINGS_VISIBLE = hasattr(occ.BRepAlgoAPI_Cut, 'HasWarnings')
KERNEL_WARNING = '当前内核绑定未提供内部布尔警告列表，已独立检查运算完成状态、实体与残差。'
PURPOSE_WARNING = '仅核验几何改动，未验证紧固件、装配用途、配合或承载能力。'


def validated_matrix(matrix):
    if (not isinstance(matrix, (list, tuple, np.ndarray))
            or len(matrix) != 4 or any(not isinstance(row, (list, tuple, np.ndarray))
            or len(row) != 4 or any(isinstance(v, (bool, np.bool_)) or
            not isinstance(v, (int, float, np.integer, np.floating)) for v in row) for row in matrix)):
        raise ValueError('placement_invalid')
    t = np.asarray(matrix, dtype=float)
    if (t.shape != (4, 4) or not np.isfinite(t).all()
            or not np.array_equal(t[3], [0, 0, 0, 1])
            or not np.allclose(t[:3,:3].T @ t[:3,:3], np.eye(3), rtol=0, atol=1e-9)
            or np.linalg.det(t[:3,:3]) <= 0):
        raise ValueError('placement_invalid')
    return t


def placed(shape, matrix):
    trsf = occ.gp_Trsf()
    trsf.SetValues(*validated_matrix(matrix)[:3].ravel().tolist())
    return shape.Moved(occ.TopLoc_Location(trsf))


def _precision(shape):
    maximum = 0.0
    for kind, cast in ((occ.TopAbs_FACE, occ.TopoDS.Face_s), (occ.TopAbs_EDGE, occ.TopoDS.Edge_s),
                       (occ.TopAbs_VERTEX, occ.TopoDS.Vertex_s)):
        for part in _mapped_shapes(shape, kind):
            tol = occ.BRep_Tool.Tolerance_s(cast(part))
            if not math.isfinite(tol) or not 0 < tol <= MAX_KERNEL_MM:
                raise ValueError('kernel_tolerance_out_of_range')
            maximum = max(maximum, tol)
    return maximum


def mass(shape):
    # OCCT's default fixed-order quadrature drifts when the integration origin
    # moves (e.g. assembly compound vs its individual solids). Use adaptive GProp.
    properties = occ.GProp_GProps()
    relative = occ.BRepGProp.VolumeProperties_s(shape, properties, 1e-11, True, False)
    volume = properties.Mass()
    center = properties.CentreOfMass().Coord()
    if (not 0 <= relative <= 1e-9 or not math.isfinite(volume)
            or volume <= 0 or not np.isfinite(center).all()):
        raise ValueError('invalid_volume_or_centroid')
    return volume, list(center)


def describe(shape, *, single=False):
    if (not isinstance(shape, occ.TopoDS_Shape) or shape.IsNull()
            or not occ.BRepCheck_Analyzer(shape).IsValid()):
        raise ValueError('invalid_brep')
    solids = _mapped_shapes(shape, occ.TopAbs_SOLID)
    if single and len(solids) != 1:
        raise ValueError('expected_one_closed_solid')
    if not solids:
        if shape.ShapeType() != occ.TopAbs_COMPOUND or any(
            _mapped_shapes(shape, kind) for kind in
            (occ.TopAbs_SHELL, occ.TopAbs_FACE, occ.TopAbs_WIRE, occ.TopAbs_EDGE, occ.TopAbs_VERTEX)
        ):
            raise ValueError('unclassified_empty_shape')
        volume = measure_shape_mass_rtuple(shape, 'volume')[0]
        if not abs(volume) < EMPTY_MM3:
            raise ValueError('invalid_empty_volume')
        return dict(valid=True, solids=0, empty=True, volumeMm3=volume, centroidMm=None, components=[])
    components = []
    for solid in solids:
        shells = _mapped_shapes(solid, occ.TopAbs_SHELL)
        if (not shells or not all(occ.BRep_Tool.IsClosed_s(shell) for shell in shells)
                or not occ.BRepCheck_Analyzer(solid).IsValid()):
            raise ValueError('invalid_closed_solid')
        volume, center = mass(solid)
        components.append(dict(volumeMm3=volume, centroidMm=center, boundsMm=_bounding_box(solid)))
    # A compound of solids with stray geometry is not a valid material difference.
    if shape.ShapeType() != occ.TopAbs_SOLID:
        for kind in (occ.TopAbs_FACE, occ.TopAbs_EDGE, occ.TopAbs_VERTEX):
            covered = occ.TopTools_IndexedMapOfShape()
            for solid in solids:
                occ.TopExp.MapShapes_s(solid, kind, covered)
            if covered.Extent() != len(_mapped_shapes(shape, kind)):
                raise ValueError('unclassified_non_solid_geometry')
    volume, center = mass(shape)
    if not math.isclose(volume, sum(c['volumeMm3'] for c in components), rel_tol=1e-9, abs_tol=INTEGRAL_MM3):
        raise ValueError('component_volume_mismatch')
    return dict(valid=True, solids=len(solids), empty=False, volumeMm3=volume, centroidMm=center,
                maxToleranceMm=_precision(shape), components=components)


def _boolean(op, a, b):
    op.SetArguments(_shape_list(a))
    op.SetTools(_shape_list(b))
    op.SetNonDestructive(True)
    op.SetToFillHistory(False)
    op.Build()
    if not op.IsDone() or (hasattr(op, 'HasErrors') and op.HasErrors()):
        raise ValueError('boolean_failed')
    if WARNINGS_VISIBLE and op.HasWarnings():
        raise ValueError('boolean_warning')
    if not 0 <= op.FuzzyValue() <= 1.01e-7:
        raise ValueError('boolean_fuzzy_tolerance')
    return op.Shape()


def difference(a, b):
    return _boolean(occ.BRepAlgoAPI_Cut(), a, b)


def clearance(shape, entry, inward, radius):
    """Require an unobstructed outward bore up to the exterior of this part."""
    box = _bounding_box(shape)
    outward = -np.asarray(inward)
    far = np.where(outward >= 0, box['max'], box['min'])
    distance = float(np.dot(far - entry, outward))
    if not math.isfinite(distance):
        raise ValueError('unverified_opening')
    # At a supporting plane even the furthest corner is behind the mouth.
    if distance <= 1e-6:
        return True
    axis = occ.gp_Ax2(occ.gp_Pnt(*entry), occ.gp_Dir(*outward))
    probe = occ.BRepPrimAPI_MakeCylinder(axis, radius, distance+1).Solid()
    intersection = _boolean(occ.BRepAlgoAPI_Common(), shape, probe)
    return describe(intersection)['empty']


def cut(a, b, report, label):
    shape = difference(a, b)
    result = describe(shape)
    report[label] = dict(**result, done=True, warningChannel=WARNINGS_VISIBLE)
    return shape, result


def expected_ring(shape, h, requested):
    axis = occ.gp_Ax2(occ.gp_Pnt(*h['entryMm']), occ.gp_Dir(*h['axis']))
    def cylinder(d):
        return occ.BRepPrimAPI_MakeCylinder(axis, d/2, h['depthMm']).Solid()

    details = {}
    ring, data = cut(cylinder(requested), cylinder(h['diameterMm']), details, 'expectedRing')
    ideal = math.pi * (requested**2 - h['diameterMm']**2) * h['depthMm'] / 4
    if data['solids'] != 1 or abs(data['volumeMm3']-ideal) > INTEGRAL_MM3:
        raise ValueError('expected_ring_invalid')
    # E minus baseline must be empty. A ring cut by any neighbouring feature is unsupported.
    _, outside = cut(ring, shape, details, 'ringOutsideStock')
    if not outside['empty']:
        raise ValueError('unsupported: 扩孔区域超出实体或侵入相邻结构')
    return ring, ideal, details


def compare(a, b, expected, report, violations, location, *, solids=1, adding=False, fill=None):
    """Compute A-B, B-A, (A-B)-E and E-(A-B). Missing results raise before success."""
    va = describe(a, single=True)
    vb = describe(b, single=True)
    report.update(before=va, after=vb)
    if vb['maxToleranceMm'] > max(1e-6, 2*va['maxToleranceMm']):
        raise ValueError('unexpected_tolerance_growth')
    removed, r = cut(a, b, report, 'removed')
    added, g = cut(b, a, report, 'added')
    balance = va['volumeMm3'] - vb['volumeMm3']
    err = abs(balance - (r['volumeMm3']-g['volumeMm3']))
    limit = max(INTEGRAL_MM3, max(va['volumeMm3'], vb['volumeMm3']) * 1e-9)
    fixed = measure_shape_mass_rtuple(a, 'volume')[0] - measure_shape_mass_rtuple(b, 'volume')[0]
    if not math.isfinite(fixed):
        raise ValueError('invalid_default_quadrature')
    report['balance'] = dict(globalDeltaMm3=balance, errorMm3=err, limitMm3=limit,
                             defaultQuadratureDeltaMm3=fixed, adaptiveEps=1e-11)
    if err > limit:
        violations.append(f'volume_balance:{location}')
    if fill is not None:
        if adding or expected is None or solids != 1:
            raise ValueError("incompatible_material_change")
        _compare_delta(added, g, fill, report, violations, location, 1, True)
    elif not adding and not g['empty']:
        violations.append(f'added:{location}')
    if adding:
        if expected is None:
            raise ValueError('missing_addition_contract')
        if not r['empty']:
            violations.append(f'unauthorized_removal:{location}')
    if expected is None:
        if not r['empty'] or not g['empty']:
            violations.append(f'protected_material:{location}')
        return
    observed, delta = (added, g) if adding else (removed, r)
    _compare_delta(observed, delta, expected, report, violations, location, solids, adding)


def _compare_delta(observed, delta, expected, report, violations, location, solids, adding):
    ring, ideal = expected
    direction = 'addition' if adding else 'removal'
    if delta['solids'] != solids or abs(delta['volumeMm3']-ideal) > INTEGRAL_MM3:
        violations.append(f'{"added" if adding else "removed"}_volume:{location}')
    if delta['empty']:
        violations.append(f'missing_{direction}:{location}')
        return
    _, outside = cut(observed, ring, report, 'addedOutsideExpected' if adding else 'removedOutsideExpected')
    _, missing = cut(ring, observed, report, 'expectedNotAdded' if adding else 'expectedNotRemoved')
    if not outside['empty']:
        violations.append(f'unauthorized_{direction}:{location}')
    if not missing['empty']:
        violations.append(f'missing_{direction}:{location}')
    if math.dist(delta['centroidMm'], mass(ring)[1]) > LINEAR_MM:
        violations.append(f'centroid:{location}')
