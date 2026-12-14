"""Exact measurements over resolved BRep selections in assembly coordinates."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Literal, Sequence

import numpy as np
from simplecadapi._cpp.occt.BRep import BRep_Tool
from simplecadapi._cpp.occt.BRepAdaptor import BRepAdaptor_Curve
from simplecadapi._cpp.occt.BRepGProp import BRepGProp
from simplecadapi._cpp.occt.GProp import GProp_GProps
from simplecadapi._cpp.occt.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_VERTEX
from simplecadapi._cpp.occt.TopLoc import TopLoc_Location
from simplecadapi._cpp.occt.TopoDS import TopoDS, TopoDS_Shape
from simplecadapi._cpp.occt.gp import gp_Trsf
from simplecadapi.inspect.brep.model import BRepEntityError
from simplecadapi.inspect.brep.queries import _distance, _linear_length, _shape_geometry

from .transforms import RigidTransform

Point = tuple[float, float, float]
Unit = Literal["mm", "deg"]
Kind = Literal["vertex", "edge", "face"]

PARALLEL_TOLERANCE_DEGREES = 0.0001
_SHAPE_KINDS: dict[object, Kind] = {
    TopAbs_VERTEX: "vertex",
    TopAbs_EDGE: "edge",
    TopAbs_FACE: "face",
}


@dataclass(frozen=True)
class MeasurementEntity:
    """A resolved definition-local subshape with optional assembly placement in mm."""

    occurrence_key: str
    topology_token: str
    shape: TopoDS_Shape
    placement: RigidTransform | None = None


@dataclass(frozen=True)
class MeasurementAnchor:
    role: str
    occurrence_key: str
    point_mm: Point


@dataclass(frozen=True)
class Measurement:
    id: str
    unit: Unit
    value: float | None
    anchors: tuple[MeasurementAnchor, ...] = ()
    status: Literal["ok", "solve_failed"] = "ok"
    reason: str | None = None
    approximate: bool = False


@dataclass(frozen=True)
class _PlacedEntity:
    occurrence_key: str
    topology_token: str
    kind: Kind
    shape: TopoDS_Shape

    @property
    def key(self) -> tuple[str, Kind, str]:
        return self.occurrence_key, self.kind, self.topology_token

    def anchor(self, role: str, point: Sequence[float]) -> MeasurementAnchor:
        x, y, z = point
        return MeasurementAnchor(role, self.occurrence_key, (float(x), float(y), float(z)))


def _place(entity: MeasurementEntity) -> _PlacedEntity:
    shape = entity.shape
    if shape.IsNull() or (kind := _SHAPE_KINDS.get(shape.ShapeType())) is None:
        raise ValueError("A measurement entity must be a non-null vertex, edge, or face")
    if not entity.occurrence_key or not entity.topology_token:
        raise ValueError("A measurement entity needs an occurrence key and topology token")

    if entity.placement is not None:
        placement = entity.placement
        axes = np.column_stack([placement[key] for key in ("x_axis", "y_axis", "z_axis")])
        origin = np.asarray(placement["origin"], dtype=float)
        if (
            axes.shape != (3, 3)
            or origin.shape != (3,)
            or not np.all(np.isfinite(axes))
            or not np.all(np.isfinite(origin))
            or not np.allclose(axes.T @ axes, np.eye(3), atol=1e-9, rtol=0)
            or float(np.linalg.det(axes)) <= 0
        ):
            raise ValueError("Assembly placement must be a finite, right-handed rigid transform")
        transform = gp_Trsf()
        transform.SetValues(*np.column_stack((axes, origin)).ravel().tolist())
        shape = shape.Moved(TopLoc_Location(transform))

    return _PlacedEntity(entity.occurrence_key, entity.topology_token, kind, shape)


def _vertex_point(entity: _PlacedEntity) -> Point:
    return BRep_Tool.Pnt_s(TopoDS.Vertex_s(entity.shape)).Coord()


def _edge_midpoint(curve: BRepAdaptor_Curve) -> np.ndarray:
    parameter = (curve.FirstParameter() + curve.LastParameter()) / 2
    return np.asarray(curve.Value(parameter).Coord())


def _edge_measurements(entity: _PlacedEntity) -> tuple[Measurement, ...]:
    edge = TopoDS.Edge_s(entity.shape)
    if BRep_Tool.Degenerated_s(edge):
        return ()
    curve = BRepAdaptor_Curve(edge)
    midpoint = _edge_midpoint(curve)
    length = Measurement(
        "edge_length", "mm", _linear_length(edge), (entity.anchor("midpoint", midpoint),)
    )
    geometry = _shape_geometry(edge, "edge")
    if geometry["type"] != "circle":
        return (length,)

    center = geometry["point"]
    radius = geometry["radius"]
    center_anchor = entity.anchor("center", center)
    rim_anchor = entity.anchor("rim", midpoint)
    return (
        length,
        Measurement(
            "circle_diameter",
            "mm",
            2 * radius,
            (entity.anchor("opposite_rim", 2 * center - midpoint), rim_anchor, center_anchor),
        ),
        Measurement("circle_radius", "mm", radius, (center_anchor, rim_anchor)),
    )


def _face_center(entity: _PlacedEntity) -> np.ndarray:
    properties = GProp_GProps()
    BRepGProp.SurfaceProperties_s(TopoDS.Face_s(entity.shape), properties)
    return np.asarray(properties.CentreOfMass().Coord())


def _aligned_angle(first: np.ndarray, second: np.ndarray) -> tuple[float, np.ndarray]:
    dot = float(np.dot(first, second))
    cross = float(np.linalg.norm(np.cross(first, second)))
    angle = math.degrees(math.atan2(cross, abs(dot)))
    return angle, -second if dot < 0 else second


def _angle_measurement(
    key: str,
    pair: tuple[_PlacedEntity, _PlacedEntity],
    angle: float,
    origin: np.ndarray,
    first: np.ndarray,
    second: np.ndarray,
) -> Measurement:
    left, right = pair
    return Measurement(
        key,
        "deg",
        angle,
        (
            left.anchor("first_origin", origin),
            left.anchor("first_ray_tip", origin + first),
            right.anchor("second_origin", origin),
            right.anchor("second_ray_tip", origin + second),
        ),
    )


def _plane_measurements(
    pair: tuple[_PlacedEntity, _PlacedEntity],
    first: dict[str, Any],
    second: dict[str, Any],
) -> tuple[Measurement, ...]:
    left, right = pair
    normal = first["direction"]
    angle, other_normal = _aligned_angle(normal, second["direction"])
    midpoint = (_face_center(left) + _face_center(right)) / 2
    angle_item = _angle_measurement(
        "plane_angle", pair, angle, midpoint, normal, other_normal
    )
    # Normalizing native directions can shift the exact boundary by a few ulps.
    at_threshold = math.isclose(angle, PARALLEL_TOLERANCE_DEGREES, rel_tol=1e-12)
    if angle > PARALLEL_TOLERANCE_DEGREES and not at_threshold:
        return (angle_item,)

    axis = (normal + other_normal) / 2
    axis /= np.linalg.norm(axis)
    left_point = midpoint + axis * np.dot(first["point"] - midpoint, normal) / np.dot(axis, normal)
    right_point = midpoint + axis * np.dot(second["point"] - midpoint, other_normal) / np.dot(
        axis, other_normal
    )
    gap = Measurement(
        "parallel_plane_distance",
        "mm",
        math.dist(left_point, right_point),
        (left.anchor("first", left_point), right.anchor("second", right_point)),
        approximate=angle > 1e-12,  # Ignore floating-point noise in plane normals.
    )
    return gap, angle_item


def _closest_measurement(pair: tuple[_PlacedEntity, _PlacedEntity]) -> Measurement:
    left, right = pair
    ordered = left.key < right.key
    first, second = pair if ordered else (right, left)
    try:
        distance, candidates = _distance(first.shape, second.shape)
        if not candidates:
            raise BRepEntityError("OpenCascade returned no nearest points")
    except (BRepEntityError, RuntimeError) as error:
        return Measurement("minimum_distance", "mm", None, status="solve_failed", reason=str(error))

    # The shared solver sorts by the CAD coordinates of the canonical input order.
    result = candidates[0]
    left_point, right_point = result["first"], result["second"]
    if not ordered:
        left_point, right_point = right_point, left_point
    return Measurement(
        "minimum_distance",
        "mm",
        distance,
        (left.anchor("first", left_point), right.anchor("second", right_point)),
    )


def _measure_pair(pair: tuple[_PlacedEntity, _PlacedEntity]) -> tuple[Measurement, ...]:
    left, right = pair
    if left.key == right.key:
        raise ValueError("A two-entity measurement needs two different selections")
    if left.kind == right.kind == "vertex":
        first, second = _vertex_point(left), _vertex_point(right)
        return (
            Measurement(
                "vertex_distance", "mm", math.dist(first, second),
                (left.anchor("first", first), right.anchor("second", second)),
            ),
        )

    measurements: tuple[Measurement, ...] = ()
    if left.kind == right.kind:
        first = _shape_geometry(left.shape, left.kind)
        second = _shape_geometry(right.shape, right.kind)
        match first["type"], second["type"]:
            case "circle", "circle":
                measurements = (
                    Measurement(
                        "circle_center_distance", "mm", math.dist(first["point"], second["point"]),
                        (left.anchor("first", first["point"]), right.anchor("second", second["point"])),
                    ),
                )
            case "line", "line":
                angle, direction = _aligned_angle(first["direction"], second["direction"])
                left_midpoint = _edge_midpoint(BRepAdaptor_Curve(TopoDS.Edge_s(left.shape)))
                right_midpoint = _edge_midpoint(BRepAdaptor_Curve(TopoDS.Edge_s(right.shape)))
                measurements = (
                    _angle_measurement(
                        "line_angle", pair, angle, (left_midpoint + right_midpoint) / 2,
                        first["direction"], direction,
                    ),
                )
            case "plane", "plane":
                measurements = _plane_measurements(pair, first, second)

    return (*measurements, _closest_measurement(pair))


def measure_entities(entities: Sequence[MeasurementEntity]) -> tuple[Measurement, ...]:
    """Return all applicable measurements and their original assembly-space anchors.

    A single edge yields its length and any circle dimensions. Two distinct
    selections yield the applicable geometric relations in selection order.
    """
    if len(entities) not in (1, 2):
        raise ValueError("Select one or two resolved entities to measure")
    left = _place(entities[0])
    if len(entities) == 2:
        return _measure_pair((left, _place(entities[1])))
    return _edge_measurements(left) if left.kind == "edge" else ()
