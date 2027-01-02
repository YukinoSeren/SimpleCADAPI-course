"""Identify only complete cylindrical, flat-bottom blind holes by their trimmed neighbours."""
from __future__ import annotations

import math
import numpy as np

from simplecadapi._cpp import _occt as occ
from simplecadapi.inspect.brep.diagnostics import _mapped_shapes
from simplecadapi.inspect.brep.io import measure_shape_mass_rtuple
from simplecadapi.scene.preview import SceneBinding
from .material import clearance

GEOMETRY_MM = 1e-6
PICK_MM = 0.12  # Triangulated picks only. Never used as a dimensional tolerance.


def require_scene(binding: SceneBinding):
    if (not isinstance(binding, SceneBinding) or not binding.ready or binding.ambiguous
            or not binding.binding_id or not binding.occurrences):
        raise ValueError('unverified_scene: 需要完整且无歧义的原生绑定')


def _complete(shape, kind):
    # A truncated neighbourhood can lose the same protected wall on both sides.
    # Compare the returned identities with an independent native index.
    items = _mapped_shapes(shape, kind)
    index = occ.TopTools_IndexedMapOfShape()
    occ.TopExp.MapShapes_s(shape, kind, index)
    ids = {index.FindIndex(item) for item in items}
    if not items or 0 in ids or len(items) != len(ids) or len(ids) != index.Extent():
        raise ValueError('incomplete_neighbourhood: 无法核对完整面边集合')
    return items


def _edges(shape):
    return [occ.TopoDS.Edge_s(x) for x in _complete(shape, occ.TopAbs_EDGE)]


def _token(items, shape):
    matches = [str(x.topo_id) for x in items if x._native_wrapped.IsSame(shape)]
    if len(matches) != 1:
        raise ValueError('unverified_token: 无法唯一映射原生拓扑')
    return matches[0]


def _ends(wall, edges, neighbours, radius, axis):
    # Exclude periodic seams, partial rims, cones, cross-drilled walls and stepped bottoms.
    ends = []
    for edge in _edges(wall):
        curve = occ.BRepAdaptor_Curve(edge)
        if curve.GetType() != occ.GeomAbs_Circle:
            if not occ.BRep_Tool.IsClosed_s(edge, wall):
                return []
            continue
        if (abs(curve.LastParameter() - curve.FirstParameter() - math.tau) > 1e-7
                or abs(curve.Circle().Radius() - radius) > GEOMETRY_MM):
            return []
        adjacent = neighbours.get(edges.FindIndex(edge), ())
        if len(adjacent) != 1:
            return []
        plane, on_outer, disk = adjacent[0]
        normal = plane.Axis().Direction().Coord()
        if abs(abs(np.dot(normal, axis)) - 1) > 1e-9:
            return []
        ends.append((on_outer, disk, np.array(curve.Circle().Location().Coord()), edge))
    return sorted(ends, key=lambda x: x[0])


def inspect_shape(shape, body=None):
    """List full internal cylindrical segments. Only proven blind holes become selectable."""
    faces = [occ.TopoDS.Face_s(x) for x in _complete(shape, occ.TopAbs_FACE)]
    index = occ.TopTools_IndexedMapOfShape()
    occ.TopExp.MapShapes_s(shape, occ.TopAbs_EDGE, index)
    neighbours = {}
    walls = []
    shoulders = []
    for face in faces:
        surf = occ.BRepAdaptor_Surface(face)
        if surf.GetType() == occ.GeomAbs_Plane:
            outer = occ.BRepTools.OuterWire_s(face)
            outer_ids = {index.FindIndex(e) for e in _edges(outer)}
            edges = _edges(face)
            for edge in edges:
                idx = index.FindIndex(edge)
                neighbours.setdefault(idx, []).append((surf.Plane(), idx in outer_ids, len(edges) == 1))
        elif surf.GetType() == occ.GeomAbs_Cylinder:
            # A broken counterbore still disqualifies the coaxial lower tier.
            # It need not itself be a complete, measurable cylinder.
            cyl = surf.Cylinder()
            origin = np.asarray(cyl.Location().Coord())
            axis = np.asarray(cyl.Axis().Direction().Coord())
            low = origin + axis*surf.FirstVParameter()
            high = origin + axis*surf.LastVParameter()
            shoulders.extend(((2*cyl.Radius(), low, axis), (2*cyl.Radius(), high, -axis)))
            if abs(surf.LastUParameter() - surf.FirstUParameter() - math.tau) < 1e-7:
                walls.append((face, surf))
        elif surf.GetType() == occ.GeomAbs_Cone:
            # A tapered counterbore may terminate in a flat annular shoulder.
            # Its lower cylinder can otherwise pass both the disk and clearance tests.
            cone = surf.Cone()
            origin = np.asarray(cone.Location().Coord())
            axis = np.asarray(cone.Axis().Direction().Coord())
            ends = []
            for v in (surf.FirstVParameter(), surf.LastVParameter()):
                point = np.asarray(surf.Value(surf.FirstUParameter(), v).Coord())
                center = origin + np.dot(point-origin, axis)*axis
                ends.append((2*math.dist(point, center), center))
            for (diameter, center), (_, other) in (ends, ends[::-1]):
                distance = math.dist(center, other)
                if distance > GEOMETRY_MM:
                    shoulders.append((diameter, center, (other-center)/distance))

    classifier = occ.BRepClass3d_SolidClassifier(shape)
    result = []
    for face, surf in walls:
        cyl = surf.Cylinder()
        r = cyl.Radius()
        origin = np.array(cyl.Location().Coord())
        axis = np.array(cyl.Axis().Direction().Coord())
        start, end = [origin + axis*v for v in (surf.FirstVParameter(), surf.LastVParameter())]
        mid = (start + end) / 2
        radial = np.array(cyl.XAxis().Direction().Coord())
        # Require real void and material on opposite sides of the wall.
        def state(point):
            classifier.Perform(occ.gp_Pnt(*point), 1e-7)
            return classifier.State()
        offset = min(0.001, r/10)
        if (state(mid + radial*(r-offset)) != occ.TopAbs_OUT
                or state(mid + radial*(r+offset)) != occ.TopAbs_IN):
            continue
        row = {'diameterMm': 2*r, 'startMm': start.tolist(), 'endMm': end.tolist(),
               'depthMm': math.dist(start, end), 'blind': False}
        result.append(row)
        ends = _ends(face, index, neighbours, r, axis)
        if len(ends) != 2 or ends[0][0] or not ends[1][0] or not ends[1][1]:
            continue
        entry, bottom = ends[0][2], ends[1][2]
        depth = math.dist(entry, bottom)
        if depth < GEOMETRY_MM:
            continue
        inward = (bottom-entry)/depth
        area, _ = measure_shape_mass_rtuple(face, 'area')
        if (abs(abs(np.dot(inward, axis))-1) > 1e-9 or abs(depth-row['depthMm']) > GEOMETRY_MM
                or not math.isclose(area, math.tau*r*depth, rel_tol=1e-8, abs_tol=1e-8)
                or state(entry - inward*offset) != occ.TopAbs_OUT
                or state(mid) != occ.TopAbs_OUT or state(bottom + inward*offset) != occ.TopAbs_IN):
            continue
        row.update(blind=True, entryMm=entry.tolist(), bottomMm=bottom.tolist(), axis=inward.tolist(),
                   depthMm=depth, materialSide='outside', entryBoundary='inner', bottomBoundary='disk')
        if body is not None:
            row.update(wallToken=_token(body._iter_faces(), face),
                       rimToken=_token(body._iter_edges(), ends[0][3]),
                       bottomToken=_token(body._iter_edges(), ends[1][3]))
    # A disk and an inner opening also occur on the *lower* tier of a stepped
    # blind hole. Exclude it using the larger internal segment at the shoulder.
    for row in result:
        if not row['blind']:
            continue
        if any(d > row['diameterMm'] and math.dist(row['entryMm'], p) <= GEOMETRY_MM
               and np.dot(axis, row['axis']) <= -1+1e-9 for d, p, axis in shoulders):
            row.update(blind=False, stepped=True)
        elif not clearance(shape, row['entryMm'], row['axis'], row['diameterMm']/2):
            row.update(blind=False, obstructed=True)
        for other in result:
            if other['diameterMm'] <= row['diameterMm']:
                continue
            ends = (other['startMm'], other['endMm'])
            if min(math.dist(row['entryMm'], p) for p in ends) <= GEOMETRY_MM:
                row.update(blind=False, stepped=True)
                other.update(stepped=True)
                break
    return result


def blind_holes(binding: SceneBinding) -> list[dict]:
    require_scene(binding)
    result = []
    for key, obj in binding.occurrences.items():
        for hole in inspect_shape(obj.shape, obj.body):
            if hole['blind']:
                result.append({**hole, 'bindingId': binding.binding_id, 'occurrenceKey': key,
                               'definitionBindingKey': obj.definition_binding_key, 'definitionId': obj.definition_id,
                               'kind': 'edge', 'topologyToken': hole['rimToken'],
                               'assemblyEntryMm': list(obj.placement.transform_point(tuple(hole['entryMm']))),
                               'assemblyBottomMm': list(obj.placement.transform_point(tuple(hole['bottomMm'])))})
    return result


def resolve_target(binding: SceneBinding, pick: dict) -> dict:
    return resolve_indexed(binding,pick,None)


def resolve_indexed(binding: SceneBinding, pick: dict, rows) -> dict:
    require_scene(binding)
    if not isinstance(pick, dict) or pick.get('bindingId') != binding.binding_id:
        raise ValueError('binding_mismatch: 请在当前模型重新选择')
    kind, token = pick.get('kind'), pick.get('topologyToken')
    key = pick.get('occurrenceKey')
    obj = binding.entity(key, pick.get('definitionBindingKey'), kind, token).occurrence
    if 'definitionId' in pick and obj.definition_id != pick['definitionId']:
        raise ValueError('definition_mismatch: 零件定义不匹配')
    if rows is None:
        rows=blind_holes(binding)
    matches = [h for h in rows if h['bindingId']==binding.binding_id and
               h['definitionBindingKey']==obj.definition_binding_key and h['occurrenceKey'] == key and
               ((kind == 'face' and h['wallToken'] == token) or
                (kind == 'edge' and token in (h['rimToken'], h['bottomToken'])))]
    if len(matches) != 1:
        raise ValueError('unsupported_feature: 请选择单一完整平底盲孔的圆边或孔壁，通孔、凸台和分段孔需另行核对')
    h = matches[0]
    if 'localPointMm' in pick:
        p = pick['localPointMm']
        if (not isinstance(p, (list, tuple)) or len(p) != 3 or
                any(type(v) not in (int, float) or not math.isfinite(v) for v in p)):
            raise ValueError('invalid_point: 点击坐标无效')
        d = np.array(p) - h['entryMm']
        along = float(np.dot(d, h['axis']))
        radial = math.dist(d, np.array(h['axis'])*along)
        required = 0 if token == h['rimToken'] else h['depthMm']
        if (abs(radial-h['diameterMm']/2) > PICK_MM or
                not -PICK_MM <= along <= h['depthMm'] + PICK_MM or
                (kind == 'edge' and abs(along-required) > PICK_MM)):
            raise ValueError('pick_mismatch: 点击坐标与原生圆边或孔壁不符')
    return {**h, 'kind': kind, 'topologyToken': token}
