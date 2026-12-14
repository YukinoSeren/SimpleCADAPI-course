"""Real SDK geometry and fixed samples for the course measurement kernel."""

from __future__ import annotations

import math
from dataclasses import replace
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path

import pytest

from simplecadapi._cpp.occt.BRep import BRep_Tool
from simplecadapi._cpp.occt.BRepAdaptor import BRepAdaptor_Curve
from simplecadapi._cpp.occt.BRepBuilderAPI import (
    BRepBuilderAPI_MakeEdge,
    BRepBuilderAPI_MakeVertex,
)
from simplecadapi._cpp.occt.GeomAbs import GeomAbs_Circle
from simplecadapi._cpp.occt.TopAbs import TopAbs_VERTEX
from simplecadapi._cpp.occt.TopExp import TopExp_Explorer
from simplecadapi._cpp.occt.TopoDS import TopoDS
from simplecadapi._cpp.occt.gp import gp_Pnt
from simplecadapi.inspect.brep.model import BRepModel
from simplecadapi.scene import measure
from simplecadapi.scene.measure import MeasurementEntity, measure_entities
from simplecadapi.scene.transforms import compose_rigid_transforms

_BASELINES_FILE = Path(__file__).resolve().parents[1] / "examples" / "course_measurement" / "baselines.py"
_BASELINES_SPEC = spec_from_file_location("course_measurement_baselines", _BASELINES_FILE)
assert _BASELINES_SPEC is not None and _BASELINES_SPEC.loader is not None
_baselines = module_from_spec(_BASELINES_SPEC)
_BASELINES_SPEC.loader.exec_module(_baselines)
box = _baselines.box
build_baselines = _baselines.build_baselines


@pytest.fixture(scope="module")
def models():
    return {name: BRepModel.from_shape(shape) for name, shape in build_baselines().items()}


def _xyz(vertex):
    return BRep_Tool.Pnt_s(TopoDS.Vertex_s(vertex)).Coord()


def _vertices(shape):
    explorer = TopExp_Explorer(shape, TopAbs_VERTEX)
    points = set()
    while explorer.More():
        points.add(_xyz(explorer.Current()))
        explorer.Next()
    return points


def _select(model, name, kind, predicate):
    selected = [
        (index, entity)
        for index, entity in enumerate(model.entity_list(kind))
        if predicate(entity)
    ]
    assert len(selected) == 1, (name, kind, len(selected))
    index, shape = selected[0]
    return MeasurementEntity(name, f"{kind}:{index}", shape)


def _line(model, name, start, end):
    return _select(model, name, "edge", lambda edge: _vertices(edge) == {start, end})


def _face(model, name, z):
    return _select(model, name, "face", lambda face: {p[2] for p in _vertices(face)} == {z})


def _circle(model, name, x):
    def at_center(edge):
        curve = BRepAdaptor_Curve(edge)
        return (
            curve.GetType() == GeomAbs_Circle
            and curve.Circle().Location().Coord() == pytest.approx((x, 0, 8))
        )

    return _select(model, name, "edge", at_center)


def _measurement(items, key, expected, unit):
    result, = [item for item in items if item.id == key]
    assert result.status == "ok"
    assert result.unit == unit
    assert result.value == pytest.approx(expected, abs=1e-8)
    return result


def _check_anchors(result, points):
    assert len(result.anchors) == len(points)
    for anchor, point in zip(result.anchors, points):
        assert anchor.point_mm == pytest.approx(point)


def _check_pair_distance(result):
    assert math.dist(*(anchor.point_mm for anchor in result.anchors)) == pytest.approx(result.value)


def test_vertices_and_straight_edge(models):
    model = models["cube"]
    start, end = (0, 0, 0), (20, 0, 0)
    first = _select(model, "cube", "vertex", lambda vertex: _xyz(vertex) == start)
    second = _select(model, "cube", "vertex", lambda vertex: _xyz(vertex) == end)
    result, = measure_entities([first, second])
    assert result.id == "vertex_distance"
    assert result.value == 20
    assert result.unit == "mm"
    _check_anchors(result, (start, end))

    edge = _line(model, "cube", start, end)
    length = _measurement(measure_entities([edge]), "edge_length", 20, "mm")
    _check_anchors(length, ((10, 0, 0),))


@pytest.mark.parametrize("name,length", [("hole_plate", 10 * math.pi), ("quarter_cylinder", 5 * math.pi / 2)])
def test_circle_or_arc_length_diameter_radius(models, name, length):
    items = measure_entities([_circle(models[name], name, 0)])
    edge = _measurement(items, "edge_length", length, "mm")
    x, y, z = edge.anchors[0].point_mm
    assert math.hypot(x, y) == pytest.approx(5)
    assert z == pytest.approx(8)
    if name == "quarter_cylinder":
        assert (x, y) == pytest.approx((5 / math.sqrt(2), 5 / math.sqrt(2)))

    diameter = _measurement(items, "circle_diameter", 10, "mm")
    radius = _measurement(items, "circle_radius", 5, "mm")
    _check_anchors(diameter, ((-x, -y, 8), (x, y, 8), (0, 0, 8)))
    _check_anchors(radius, ((0, 0, 8), (x, y, 8)))


def test_two_hole_centers_and_nearest_points(models):
    first = _circle(models["two_hole_plate"], "plate", -12)
    second = _circle(models["two_hole_plate"], "plate", 12)
    items = measure_entities([first, second])
    centers = _measurement(items, "circle_center_distance", 24, "mm")
    _check_anchors(centers, ((-12, 0, 8), (12, 0, 8)))
    minimum = _measurement(items, "minimum_distance", 21.3, "mm")
    _check_anchors(minimum, ((-10.65, 0, 8), (10.65, 0, 8)))
    _check_pair_distance(minimum)


def test_parallel_planes_use_supports_not_finite_face_distance(models):
    plate = models["hole_plate"]
    items = measure_entities([_face(plate, "plate", 0), _face(plate, "plate", 8)])
    gap = _measurement(items, "parallel_plane_distance", 8, "mm")
    _check_anchors(gap, ((0, 0, 0), (0, 0, 8)))
    assert not gap.approximate
    _measurement(items, "plane_angle", 0, "deg")

    first = _face(models["left_block"], "left", 1)
    second = _face(models["right_block"], "right", 5)
    items = measure_entities([first, second])
    gap = _measurement(items, "parallel_plane_distance", 4, "mm")
    _check_anchors(gap, ((3.5, 1, 1), (3.5, 1, 5)))
    closest = _measurement(items, "minimum_distance", 5, "mm")
    _check_pair_distance(closest)
    _measurement(items, "plane_angle", 0, "deg")


def _rotate_x(angle, origin=(0, 0, 0)):
    radians = math.radians(angle)
    cosine, sine = math.cos(radians), math.sin(radians)
    return {
        "origin": origin,
        "x_axis": (1, 0, 0),
        "y_axis": (0, cosine, sine),
        "z_axis": (0, -sine, cosine),
    }


@pytest.mark.parametrize(
    "angle,has_gap,approximate",
    [
        (30.0, False, False),
        (1e-13, True, False),
        (0.00005, True, True),
        (0.0001, True, True),
        (0.00010000001, False, False),
        (0.0002, False, False),
    ],
)
def test_planar_angles_and_unrounded_parallel_threshold(angle, has_gap, approximate):
    model = BRepModel.from_shape(box((-2, -1, -1), (4, 2, 1)))
    first = _face(model, "lower", 0)
    second = replace(first, occurrence_key="upper", placement=_rotate_x(angle, (0, 0, 8)))
    for left, right in [(first, second), (second, first)]:
        items = measure_entities([left, right])
        _measurement(items, "plane_angle", angle, "deg")
        assert ("parallel_plane_distance" in {item.id for item in items}) is has_gap
        if has_gap:
            gap = _measurement(items, "parallel_plane_distance", 8, "mm")
            assert gap.approximate is approximate
            points = {a.occurrence_key: a.point_mm for a in gap.anchors}
            assert points["lower"][2] == pytest.approx(0)
            _, y, z = points["upper"]
            assert z == pytest.approx(8 + y * math.tan(math.radians(angle)))


def test_line_angles_and_minimum_points_in_either_order(models):
    first = _line(models["straight_prism"], "straight", (0, 0, 0), (5, 0, 0))
    second = _line(models["angled_prism"], "angled", (0, 0, 3), (-5, 5, 3))
    for indices in [(first, second), (second, first), (first, replace(second, shape=second.shape.Reversed()))]:
        items = measure_entities(indices)
        _measurement(items, "line_angle", 45, "deg")
        result = _measurement(items, "minimum_distance", 3, "mm")
        assert {a.occurrence_key: a.point_mm for a in result.anchors} == pytest.approx(
            {"straight": (0, 0, 0), "angled": (0, 0, 3)}
        )


def _edge(name, start, end):
    shape = BRepBuilderAPI_MakeEdge(gp_Pnt(*start), gp_Pnt(*end)).Edge()
    return MeasurementEntity(name, "edge:0", shape)


def _vertex(name, point):
    shape = BRepBuilderAPI_MakeVertex(gp_Pnt(*point)).Vertex()
    return MeasurementEntity(name, "vertex:0", shape)


def test_finite_distances_zero_distance_and_repeatable_equal_solutions(models):
    vertex = _select(models["distance_vertex"], "V", "vertex", lambda shape: _xyz(shape) == (0, 0, 4))
    a = _line(models["distance_a"], "A", (0, 0, 0), (10, 0, 0))
    b = _line(models["distance_b"], "B", (4, 3, 4), (8, 3, 4))
    c = _line(models["distance_c"], "C", (3, -2, 0), (3, 2, 0))
    face = _face(models["distance_face"], "F", 0)

    for left, right, value, endpoints in [
        (vertex, c, 5, ((0, 0, 4), (3, 0, 0))),
        (vertex, face, 4, ((0, 0, 4), (0, 0, 0))),
        (a, b, 5, ((4, 0, 0), (4, 3, 4))),
        (a, c, 0, ((3, 0, 0), (3, 0, 0))),
    ]:
        for first, second, expected in [
            (left, right, endpoints), (right, left, endpoints[::-1]), (left, right, endpoints),
        ]:
            result = _measurement(measure_entities([first, second]), "minimum_distance", value, "mm")
            _check_anchors(result, expected)
            _check_pair_distance(result)

    edge_to_face = _measurement(measure_entities([b, face]), "minimum_distance", 4, "mm")
    _check_pair_distance(edge_to_face)
    assert edge_to_face.anchors[0].point_mm[2] == pytest.approx(4)
    assert edge_to_face.anchors[1].point_mm[2] == pytest.approx(0)
    coplanar = replace(face, occurrence_key="coplanar")
    results = measure_entities([face, coplanar])
    _measurement(results, "minimum_distance", 0, "mm")
    _measurement(results, "parallel_plane_distance", 0, "mm")
    coincident = replace(vertex, occurrence_key="same-point")
    _check_anchors(
        _measurement(measure_entities([vertex, coincident]), "vertex_distance", 0, "mm"),
        ((0, 0, 4), (0, 0, 4)),
    )


def test_opposed_plane_normals():
    model = BRepModel.from_shape(box((-1, -1, -1), (2, 2, 1)))
    first = _face(model, "bottom", 0)
    placement = {
        "origin": (0, 0, 8),
        "x_axis": (1, 0, 0),
        "y_axis": (0, -1, 0),
        "z_axis": (0, 0, -1),
    }
    second = replace(first, occurrence_key="top", placement=placement)
    for left, right in ((first, second), (second, first)):
        items = measure_entities([left, right])
        _measurement(items, "plane_angle", 0, "deg")
        gap = _measurement(items, "parallel_plane_distance", 8, "mm")
        assert not gap.approximate
        assert {a.occurrence_key: a.point_mm[2] for a in gap.anchors} == {"bottom": 0, "top": 8}


def test_nested_placement_same_definition_and_token():
    model = BRepModel.from_shape(box((1, 2, 3), (1, 1, 1)))
    first = _select(model, "original", "vertex", lambda shape: _xyz(shape) == (1, 2, 3))
    parent = {
        "origin": (30, 0, 0),
        "x_axis": (0, 1, 0),
        "y_axis": (-1, 0, 0),
        "z_axis": (0, 0, 1),
    }
    child = _rotate_x(90, (10, 0, 0))
    second = replace(first, occurrence_key="placed", placement=compose_rigid_transforms(parent, child))
    items = measure_entities([first, second])
    result = _measurement(items, "vertex_distance", math.sqrt(1106), "mm")
    _check_anchors(result, ((1, 2, 3), (33, 11, 2)))
    assert [a.occurrence_key for a in result.anchors] == ["original", "placed"]


def test_rejects_duplicate_topology_and_invalid_placement():
    entity = _vertex("V", (0, 0, 0))
    with pytest.raises(ValueError, match="different selections"):
        measure_entities([entity, entity])
    with pytest.raises(ValueError, match="rigid"):
        measure_entities([replace(entity, placement={**_rotate_x(0), "x_axis": (2, 0, 0)})])
    assert measure_entities([entity]) == ()


def test_failed_nearest_query_preserves_independent_angle(monkeypatch):
    first = _edge("A", (0, 0, 0), (10, 0, 0))
    second = _edge("B", (0, 0, 1), (0, 10, 1))
    monkeypatch.setattr(measure, "_distance", lambda *_: (0, []))
    items = measure_entities([first, second])
    _measurement(items, "line_angle", 90, "deg")
    failed = items[-1]
    assert failed.id == "minimum_distance"
    assert failed.status == "solve_failed"
    assert failed.reason
    assert failed.value is None
