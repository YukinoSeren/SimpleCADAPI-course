"""Single-part exact planar sectioning with raw pre-filter evidence and bounded curve sampling.

This module implements node S-01 independently of formal HTTP routes and keeps
``simplecadapi.inspect.brep.queries`` strictly read-only. Callers provide a
single part shape in local CAD millimeter coordinates plus a local plane
``(origin_mm, normal)`` and receive a classified result aligned with
``contracts/inspection-http-1.schema.json``.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal, Mapping, Sequence

import numpy as np
from simplecadapi._cpp.occt.BRep import BRep_Tool
from simplecadapi._cpp.occt.BRepAdaptor import BRepAdaptor_Curve
from simplecadapi._cpp.occt.BRepAlgoAPI import BRepAlgoAPI_Section
from simplecadapi._cpp.occt.BRepGProp import BRepGProp
from simplecadapi._cpp.occt.GProp import GProp_GProps
from simplecadapi._cpp.occt.GeomAbs import (
    GeomAbs_BSplineCurve,
    GeomAbs_Circle,
    GeomAbs_Ellipse,
    GeomAbs_Line,
)
from simplecadapi._cpp.occt.TopAbs import TopAbs_EDGE, TopAbs_REVERSED, TopAbs_VERTEX
from simplecadapi._cpp.occt.TopExp import TopExp
from simplecadapi._cpp.occt.TopTools import TopTools_IndexedMapOfShape
from simplecadapi._cpp.occt.TopoDS import TopoDS, TopoDS_Edge, TopoDS_Shape
from simplecadapi._cpp.occt.gp import gp_Dir, gp_Pln, gp_Pnt, gp_Vec
from simplecadapi._glue.bridge import native_occt
from simplecadapi.inspect.brep.io import xyz
from simplecadapi.inspect.brep.model import BRepModel, load_step_rbrepmodel

SectionStatus = Literal[
    "ready",
    "empty",
    "contact_only",
    "filtered_empty",
    "incomplete",
    "precision_unmet",
    "budget_exceeded",
    "solve_failed",
]

DEFAULT_SAMPLES_PER_EDGE = 64
MIN_SAMPLES_PER_EDGE = 4
MAX_SAMPLES_PER_EDGE = 4096
DEFAULT_MAX_POINTS_PER_EDGE = 4096
DEFAULT_MAX_TOTAL_EVALUATIONS = 65536
DEFAULT_SECTION_TOLERANCE = 1.0e-7
MIN_CERTIFIABLE_CHORD_ERROR_MM = 1.0e-9
_MAX_SUBDIVISION_DEPTH = 20
_MIN_CURVED_INITIAL_SEGMENTS = 8

_HTTP_STATUS_BY_SECTION_STATUS: dict[SectionStatus, int] = {
    "ready": 200,
    "empty": 200,
    "contact_only": 422,
    "filtered_empty": 422,
    "incomplete": 422,
    "precision_unmet": 422,
    "budget_exceeded": 422,
    "solve_failed": 500,
}

_QUERY_IDENTITY_FIELDS = (
    "server_instance_id",
    "activation_epoch",
    "kernel_epoch",
    "binding_id",
    "request_id",
)
_SECTION_IDENTITY_FIELDS = (
    "occurrence_key",
    "section_session_id",
    "plane_revision",
)
_DIAGNOSTIC_IDENTITY_FIELDS = ("workspace_id", "notebook_key")


class SectionInputError(ValueError):
    """Pre-allocation input validation failure for single-part section queries."""

    def __init__(self, error_code: str, message: str) -> None:
        super().__init__(message)
        self.error_code = error_code
        self.message = message


class _BudgetExceededError(Exception):
    """Raised when per-edge point cap or query evaluation budget is exhausted."""


class _PrecisionUnmetError(Exception):
    """Raised when a curve's chord error bound cannot be certified within target."""


@dataclass
class _SamplingBudget:
    max_points_per_edge: int
    max_total_evaluations: int
    total_evaluations: int = 0

    def consume(self, count: int) -> None:
        if count < 0:
            raise ValueError("Budget consumption must be non-negative")
        if self.total_evaluations + count > self.max_total_evaluations:
            raise _BudgetExceededError(
                f"Section sampling evaluation budget exhausted "
                f"({self.total_evaluations} + {count} > {self.max_total_evaluations})"
            )
        self.total_evaluations += count

    def check_edge_points(self, count: int) -> None:
        if count > self.max_points_per_edge:
            raise _BudgetExceededError(
                f"Section edge point limit exceeded ({count} > {self.max_points_per_edge})"
            )


@dataclass(frozen=True)
class _CurveJet:
    param: float
    point: np.ndarray
    d1: np.ndarray | None
    d2: np.ndarray | None


def _is_strict_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_real_number(value: object) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _validate_vec3(value: Sequence[float], name: str) -> np.ndarray:
    if isinstance(value, (str, bytes)) or not isinstance(value, Sequence) or len(value) != 3:
        raise SectionInputError("invalid_plane", f"{name} must contain exactly three numbers")
    coords: list[float] = []
    for item in value:
        if not _is_real_number(item):
            raise SectionInputError("invalid_plane", f"{name} must contain finite real numbers")
        coord = float(item)
        if not math.isfinite(coord):
            raise SectionInputError("invalid_plane", f"{name} must contain finite real numbers")
        coords.append(coord)
    return np.asarray(coords, dtype=float)


def _validate_positive_finite(value: object, name: str, error_code: str = "invalid_request") -> float:
    if not _is_real_number(value):
        raise SectionInputError(error_code, f"{name} must be a finite positive number")
    result = float(value)
    if not math.isfinite(result) or result <= 0.0:
        raise SectionInputError(error_code, f"{name} must be greater than zero")
    return result


def _validate_sampling_params(
    samples_per_edge: int | None,
    max_chord_error_mm: float | None,
    max_points_per_edge: int,
    max_total_evaluations: int,
) -> tuple[int | None, float | None, int, int]:
    if not _is_strict_int(max_points_per_edge) or not (2 <= max_points_per_edge <= MAX_SAMPLES_PER_EDGE):
        raise SectionInputError(
            "invalid_request",
            f"max_points_per_edge must be an integer in [2, {MAX_SAMPLES_PER_EDGE}]",
        )
    if not _is_strict_int(max_total_evaluations) or max_total_evaluations < 1:
        raise SectionInputError(
            "invalid_request",
            "max_total_evaluations must be a positive integer",
        )
    validated_samples: int | None = None
    if samples_per_edge is not None:
        if not _is_strict_int(samples_per_edge) or not (
            MIN_SAMPLES_PER_EDGE <= samples_per_edge <= MAX_SAMPLES_PER_EDGE
        ):
            raise SectionInputError(
                "invalid_request",
                f"samples_per_edge must be an integer in [{MIN_SAMPLES_PER_EDGE}, {MAX_SAMPLES_PER_EDGE}]",
            )
        validated_samples = int(samples_per_edge)
    validated_chord: float | None = None
    if max_chord_error_mm is not None:
        validated_chord = _validate_positive_finite(
            max_chord_error_mm, "max_chord_error_mm", error_code="invalid_request"
        )
    return validated_samples, validated_chord, int(max_points_per_edge), int(max_total_evaluations)


def _plane_basis(
    origin: np.ndarray, normal: np.ndarray
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    magnitude = float(np.linalg.norm(normal))
    if not math.isfinite(magnitude) or magnitude <= 1.0e-12:
        raise SectionInputError("invalid_plane", "normal must be a non-zero vector")
    unit_normal = normal / magnitude
    reference = np.asarray([1.0, 0.0, 0.0], dtype=float)
    if abs(float(np.dot(reference, unit_normal))) > 0.9:
        reference = np.asarray([0.0, 1.0, 0.0], dtype=float)
    x_axis = np.cross(reference, unit_normal)
    x_axis /= float(np.linalg.norm(x_axis))
    y_axis = np.cross(unit_normal, x_axis)
    return origin, unit_normal, x_axis, y_axis


def _resolve_source_shape(shape_or_model: Any) -> TopoDS_Shape:
    if isinstance(shape_or_model, TopoDS_Shape):
        return shape_or_model
    if isinstance(shape_or_model, BRepModel):
        return shape_or_model._material_union() if shape_or_model.bodies else shape_or_model.root
    if isinstance(shape_or_model, (str, Path)):
        model = load_step_rbrepmodel(shape_or_model)
        return model._material_union() if model.bodies else model.root

    candidate = shape_or_model
    if hasattr(candidate, "body") and not isinstance(candidate, TopoDS_Shape):
        candidate = candidate.body
    if hasattr(candidate, "_native_wrapped"):
        candidate = candidate._native_wrapped
    elif hasattr(candidate, "cq_solid") and hasattr(candidate.cq_solid, "wrapped"):
        candidate = candidate.cq_solid.wrapped
    elif hasattr(candidate, "wrapped"):
        candidate = candidate.wrapped

    resolved = native_occt(candidate)
    if isinstance(resolved, TopoDS_Shape):
        return resolved
    raise TypeError(
        "shape must be a TopoDS_Shape, SimpleCAD Solid/Part, BRepModel, or STEP path"
    )


def _run_raw_section(
    source: TopoDS_Shape,
    origin: np.ndarray,
    unit_normal: np.ndarray,
    tolerance: float,
) -> tuple[TopoDS_Shape, int, int]:
    plane = gp_Pln(gp_Pnt(*origin), gp_Dir(*unit_normal))
    operation = BRepAlgoAPI_Section(source, plane, False)
    operation.SetNonDestructive(True)
    operation.SetFuzzyValue(tolerance)
    operation.Build()
    if not operation.IsDone():
        raise RuntimeError("OpenCascade BRepAlgoAPI_Section did not complete")
    section_shape = operation.Shape()
    edge_map = TopTools_IndexedMapOfShape()
    vertex_map = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(section_shape, TopAbs_EDGE, edge_map)
    TopExp.MapShapes_s(section_shape, TopAbs_VERTEX, vertex_map)
    return section_shape, int(edge_map.Extent()), int(vertex_map.Extent())


def _linear_length(edge: TopoDS_Edge) -> float:
    properties = GProp_GProps()
    BRepGProp.LinearProperties_s(edge, properties)
    return float(properties.Mass())


def _sample_length(points: Sequence[Sequence[float]]) -> float:
    if len(points) < 2:
        return 0.0
    arr = np.asarray(points, dtype=float)
    diffs = arr[1:] - arr[:-1]
    return float(np.sum(np.linalg.norm(diffs, axis=1)))


def _plane_coordinates(
    point: Sequence[float],
    origin: np.ndarray,
    x_axis: np.ndarray,
    y_axis: np.ndarray,
) -> list[float]:
    offset = np.asarray(point, dtype=float) - origin
    return [float(np.dot(offset, x_axis)), float(np.dot(offset, y_axis))]


def _polygon_area(points: Sequence[Sequence[float]]) -> float:
    if len(points) < 4:
        return 0.0
    values = np.asarray(points, dtype=float)
    return float(
        0.5
        * abs(
            np.dot(values[:-1, 0], values[1:, 1])
            - np.dot(values[:-1, 1], values[1:, 0])
        )
    )


def _point_in_polygon(
    point: Sequence[float],
    polygon: Sequence[Sequence[float]],
) -> bool:
    x_value, y_value = point
    inside = False
    for first, second in zip(polygon, polygon[1:]):
        x_first, y_first = first
        x_second, y_second = second
        crosses = (y_first > y_value) != (y_second > y_value)
        if crosses:
            intersection = (x_second - x_first) * (y_value - y_first) / (
                y_second - y_first
            ) + x_first
            if x_value < intersection:
                inside = not inside
    return inside


def _point_to_segment_distance(point: np.ndarray, start: np.ndarray, end: np.ndarray) -> float:
    segment = end - start
    seg_sq = float(np.dot(segment, segment))
    if seg_sq <= 1.0e-24:
        return float(np.linalg.norm(point - start))
    t = float(np.dot(point - start, segment)) / seg_sq
    t = max(0.0, min(1.0, t))
    projection = start + t * segment
    return float(np.linalg.norm(point - projection))


def _perp_norm(vec: np.ndarray, unit_dir: np.ndarray) -> float:
    perp = vec - float(np.dot(vec, unit_dir)) * unit_dir
    return float(np.linalg.norm(perp))


def _eval_point(curve: BRepAdaptor_Curve, param: float, budget: _SamplingBudget) -> np.ndarray:
    budget.consume(1)
    pt = curve.Value(float(param))
    arr = np.asarray(xyz(pt), dtype=float)
    if not np.all(np.isfinite(arr)):
        raise _PrecisionUnmetError("Curve evaluation produced non-finite coordinates")
    return arr


def _eval_jet(curve: BRepAdaptor_Curve, param: float, budget: _SamplingBudget) -> _CurveJet:
    budget.consume(1)
    pnt = gp_Pnt()
    v1 = gp_Vec()
    v2 = gp_Vec()
    try:
        curve.D2(float(param), pnt, v1, v2)
        p_arr = np.asarray([pnt.X(), pnt.Y(), pnt.Z()], dtype=float)
        d1_arr = np.asarray([v1.X(), v1.Y(), v1.Z()], dtype=float)
        d2_arr = np.asarray([v2.X(), v2.Y(), v2.Z()], dtype=float)
        if not (np.all(np.isfinite(p_arr)) and np.all(np.isfinite(d1_arr)) and np.all(np.isfinite(d2_arr))):
            raise _PrecisionUnmetError("Curve D2 evaluation produced non-finite values")
        return _CurveJet(param=float(param), point=p_arr, d1=d1_arr, d2=d2_arr)
    except _PrecisionUnmetError:
        raise
    except Exception:
        pass

    try:
        curve.D1(float(param), pnt, v1)
        p_arr = np.asarray([pnt.X(), pnt.Y(), pnt.Z()], dtype=float)
        d1_arr = np.asarray([v1.X(), v1.Y(), v1.Z()], dtype=float)
        if not (np.all(np.isfinite(p_arr)) and np.all(np.isfinite(d1_arr))):
            raise _PrecisionUnmetError("Curve D1 evaluation produced non-finite values")
        return _CurveJet(param=float(param), point=p_arr, d1=d1_arr, d2=None)
    except _PrecisionUnmetError:
        raise
    except Exception as exc:
        raise _PrecisionUnmetError(f"Curve derivatives unavailable for chord verification: {exc}") from exc


def _circle_required_segments(radius: float, angle_span: float, max_chord_error_mm: float) -> int:
    if radius <= 0.0 or angle_span <= 0.0:
        return 1
    if max_chord_error_mm < MIN_CERTIFIABLE_CHORD_ERROR_MM:
        raise _PrecisionUnmetError(
            f"Requested max_chord_error_mm ({max_chord_error_mm}) is below certifiable floor "
            f"({MIN_CERTIFIABLE_CHORD_ERROR_MM} mm)"
        )
    ratio = max_chord_error_mm / radius
    if ratio >= 2.0:
        min_segments = 3 if angle_span >= math.pi else 1
        return min_segments
    cos_half_step = max(-1.0, min(1.0, 1.0 - ratio))
    half_step = math.acos(cos_half_step)
    if half_step <= 0.0:
        raise _PrecisionUnmetError("Circle chord tolerance underflowed angular step")
    segments = int(math.ceil(angle_span / (2.0 * half_step)))
    if angle_span >= 1.5 * math.pi:
        segments = max(segments, 3)
    return max(1, segments)


def _circle_sag(radius: float, angle_span: float, segments: int) -> float:
    if radius <= 0.0 or angle_span <= 0.0 or segments < 1:
        return 0.0
    half_angle = min(math.pi, angle_span / (2.0 * segments))
    return float(radius * (1.0 - math.cos(half_angle)))


def _sample_uniform(
    curve: BRepAdaptor_Curve,
    first: float,
    last: float,
    count: int,
    budget: _SamplingBudget,
) -> list[list[float]]:
    budget.check_edge_points(count)
    budget.consume(count)
    points: list[list[float]] = []
    for parameter in np.linspace(first, last, count):
        pt = curve.Value(float(parameter))
        coords = xyz(pt)
        if not all(math.isfinite(c) for c in coords):
            raise _PrecisionUnmetError("Curve evaluation produced non-finite coordinates")
        points.append(coords)
    return points


def _initial_breakpoints(
    curve: BRepAdaptor_Curve,
    curve_type: Any,
    first: float,
    last: float,
    min_segments: int,
    max_points_per_edge: int,
) -> list[float]:
    lo, hi = (first, last) if first <= last else (last, first)
    breakpoints: list[float] = list(np.linspace(lo, hi, min_segments + 1))

    if curve_type == GeomAbs_BSplineCurve:
        try:
            bspline = curve.BSpline()
            degree = int(bspline.Degree())
            if degree >= 2:
                kinks: list[float] = []
                for idx in range(1, int(bspline.NbKnots()) + 1):
                    knot = float(bspline.Knot(idx))
                    if lo < knot < hi and int(bspline.Multiplicity(idx)) >= degree:
                        kinks.append(knot)
                if len(kinks) <= max_points_per_edge // 2:
                    breakpoints.extend(kinks)
        except Exception:
            pass

    breakpoints.sort()
    deduped: list[float] = []
    span = max(1.0, abs(hi - lo))
    eps = 1.0e-12 * span
    for param in breakpoints:
        if not deduped or abs(param - deduped[-1]) > eps:
            deduped.append(param)
    if deduped[0] != lo:
        deduped[0] = lo
    if deduped[-1] != hi:
        deduped[-1] = hi
    if first > last:
        deduped.reverse()
    return deduped


def _interval_error_bound(
    left: _CurveJet,
    mid: _CurveJet,
    right: _CurveJet,
    analytic_max_d2: float | None,
) -> float:
    h = abs(right.param - left.param)
    chord = right.point - left.point
    chord_len = float(np.linalg.norm(chord))
    mid_dist = _point_to_segment_distance(mid.point, left.point, right.point)

    if chord_len <= 1.0e-12:
        vel_max = 0.0
        for d1 in (left.d1, mid.d1, right.d1):
            if d1 is not None:
                vel_max = max(vel_max, float(np.linalg.norm(d1)))
        bound = max(mid_dist, 0.25 * h * vel_max)
        if analytic_max_d2 is not None:
            bound = max(bound, analytic_max_d2 * (h * h) / 8.0)
        return bound

    unit_chord = chord / chord_len
    bounds = [mid_dist]

    if left.d1 is not None and right.d1 is not None:
        v0_perp = _perp_norm(left.d1, unit_chord)
        v1_perp = _perp_norm(right.d1, unit_chord)
        hermite_bound = (h / 8.0) * (v0_perp + v1_perp)
        bounds.append(hermite_bound)
        if mid.d1 is not None:
            vm_perp = _perp_norm(mid.d1, unit_chord)
            bounds.append((h / 4.0) * vm_perp)

    if analytic_max_d2 is not None:
        bounds.append(analytic_max_d2 * (h * h) / 8.0)
    else:
        a_perp_max = 0.0
        has_d2 = False
        for d2 in (left.d2, mid.d2, right.d2):
            if d2 is not None:
                has_d2 = True
                a_perp_max = max(a_perp_max, _perp_norm(d2, unit_chord))
        if has_d2:
            bounds.append(1.5 * a_perp_max * (h * h) / 8.0)

    return float(max(bounds))


def _sample_curve_adaptive(
    curve: BRepAdaptor_Curve,
    curve_type: Any,
    first: float,
    last: float,
    min_samples: int | None,
    max_chord_error_mm: float,
    budget: _SamplingBudget,
) -> tuple[list[list[float]], float]:
    if max_chord_error_mm < MIN_CERTIFIABLE_CHORD_ERROR_MM:
        raise _PrecisionUnmetError(
            f"Requested max_chord_error_mm ({max_chord_error_mm}) is below certifiable floor "
            f"({MIN_CERTIFIABLE_CHORD_ERROR_MM} mm)"
        )

    analytic_max_d2: float | None = None
    if curve_type == GeomAbs_Ellipse:
        ellipse = curve.Ellipse()
        analytic_max_d2 = float(max(ellipse.MajorRadius(), ellipse.MinorRadius()))

    min_segments = _MIN_CURVED_INITIAL_SEGMENTS
    if min_samples is not None:
        min_segments = max(min_segments, min_samples - 1)

    breakpoints = _initial_breakpoints(
        curve,
        curve_type,
        first,
        last,
        min_segments=min_segments,
        max_points_per_edge=budget.max_points_per_edge,
    )
    budget.check_edge_points(len(breakpoints))
    jets = [_eval_jet(curve, u, budget) for u in breakpoints]

    output_points: list[list[float]] = [jets[0].point.tolist()]
    worst_bound = 0.0

    # Iterative stack of (left_jet, right_jet, depth) processed left-to-right.
    stack: list[tuple[_CurveJet, _CurveJet, int]] = [
        (jets[i], jets[i + 1], 0) for i in range(len(jets) - 2, -1, -1)
    ]

    while stack:
        left, right, depth = stack.pop()
        u_mid = 0.5 * (left.param + right.param)
        mid = _eval_jet(curve, u_mid, budget)
        bound = _interval_error_bound(left, mid, right, analytic_max_d2)

        # If D2 was unavailable, also verify quarter points so S-curves and
        # non-constant-speed segments cannot hide interior error.
        if left.d2 is None or mid.d2 is None or right.d2 is None:
            q1 = _eval_point(curve, 0.75 * left.param + 0.25 * right.param, budget)
            q3 = _eval_point(curve, 0.25 * left.param + 0.75 * right.param, budget)
            bound = max(
                bound,
                _point_to_segment_distance(q1, left.point, right.point),
                _point_to_segment_distance(q3, left.point, right.point),
            )

        if bound <= max_chord_error_mm:
            output_points.append(right.point.tolist())
            worst_bound = max(worst_bound, bound)
            continue

        param_span = abs(right.param - left.param)
        param_scale = max(1.0, abs(left.param), abs(right.param))
        if depth >= _MAX_SUBDIVISION_DEPTH or param_span <= 1.0e-12 * param_scale:
            raise _PrecisionUnmetError(
                f"Unable to certify chord error <= {max_chord_error_mm} mm "
                f"(residual bound {bound:.6g} mm at depth {depth})"
            )

        # Splitting adds 1 more future output vertex beyond what is already queued.
        projected_points = len(output_points) + len(stack) + 2
        budget.check_edge_points(projected_points)
        stack.append((mid, right, depth + 1))
        stack.append((left, mid, depth + 1))

    return output_points, worst_bound


def _sample_section_edge(
    edge: TopoDS_Edge,
    samples_per_edge: int | None,
    max_chord_error_mm: float | None,
    budget: _SamplingBudget,
) -> tuple[list[list[float]], str, float]:
    curve = BRepAdaptor_Curve(edge)
    curve_type = curve.GetType()
    curve_name = str(curve_type).split(".")[-1].removeprefix("GeomAbs_")

    first = float(curve.FirstParameter())
    last = float(curve.LastParameter())
    if not (math.isfinite(first) and math.isfinite(last)) or abs(last - first) <= 1.0e-15:
        return [], curve_name, 0.0
    if edge.Orientation() == TopAbs_REVERSED:
        first, last = last, first

    if curve_type == GeomAbs_Line:
        points = _sample_uniform(curve, first, last, 2, budget)
        return points, curve_name, 0.0

    if curve_type == GeomAbs_Circle:
        circle = curve.Circle()
        radius = float(circle.Radius())
        angle_span = abs(last - first)
        if max_chord_error_mm is None:
            count = DEFAULT_SAMPLES_PER_EDGE if samples_per_edge is None else samples_per_edge
            points = _sample_uniform(curve, first, last, count, budget)
            sag = _circle_sag(radius, angle_span, count - 1)
            return points, curve_name, sag

        req_segments = _circle_required_segments(radius, angle_span, max_chord_error_mm)
        req_count = req_segments + 1
        if samples_per_edge is not None:
            req_count = max(req_count, samples_per_edge)
        else:
            req_count = max(req_count, MIN_SAMPLES_PER_EDGE)
        budget.check_edge_points(req_count)
        points = _sample_uniform(curve, first, last, req_count, budget)
        sag = _circle_sag(radius, angle_span, req_count - 1)
        if sag > max_chord_error_mm + 1.0e-12:
            raise _PrecisionUnmetError(
                f"Analytical circle chord sag {sag:.6g} mm exceeds {max_chord_error_mm} mm"
            )
        return points, curve_name, sag

    if max_chord_error_mm is None:
        count = DEFAULT_SAMPLES_PER_EDGE if samples_per_edge is None else samples_per_edge
        points = _sample_uniform(curve, first, last, count, budget)
        return points, curve_name, 0.0

    points, worst_bound = _sample_curve_adaptive(
        curve,
        curve_type,
        first,
        last,
        min_samples=samples_per_edge,
        max_chord_error_mm=max_chord_error_mm,
        budget=budget,
    )
    return points, curve_name, worst_bound


def _assemble_contours(
    edges: list[dict[str, Any]],
    connection_tolerance: float,
    origin: np.ndarray,
    x_axis: np.ndarray,
    y_axis: np.ndarray,
) -> list[dict[str, Any]]:
    unused = {edge["index"] for edge in edges}
    by_index = {edge["index"]: edge for edge in edges}

    def endpoint_matches(point: Sequence[float], candidate: Sequence[float]) -> bool:
        return float(np.linalg.norm(np.asarray(point) - np.asarray(candidate))) <= connection_tolerance

    def endpoint_degree(point: Sequence[float]) -> int:
        return sum(
            endpoint_matches(point, edge["samples_3d"][0])
            + endpoint_matches(point, edge["samples_3d"][-1])
            for edge in edges
        )

    contours: list[dict[str, Any]] = []
    while unused:
        first_index = min(unused)
        first = by_index[first_index]
        reverse = False
        start_deg = endpoint_degree(first["samples_3d"][0])
        end_deg = endpoint_degree(first["samples_3d"][-1])
        if start_deg == 2 and end_deg != 2:
            reverse = True
        elif start_deg == end_deg:
            reverse = tuple(first["samples_3d"][-1]) < tuple(first["samples_3d"][0])

        ordered: list[tuple[dict[str, Any], bool]] = [(first, reverse)]
        unused.remove(first_index)
        end = (first["samples_3d"][::-1] if reverse else first["samples_3d"])[-1]

        while unused:
            matches: list[tuple[int, bool]] = []
            for index in sorted(unused):
                candidate = by_index[index]
                if endpoint_matches(end, candidate["samples_3d"][0]):
                    matches.append((index, False))
                elif endpoint_matches(end, candidate["samples_3d"][-1]):
                    matches.append((index, True))
            if not matches:
                break
            index, rev = min(matches)
            candidate = by_index[index]
            ordered.append((candidate, rev))
            unused.remove(index)
            end = (candidate["samples_3d"][::-1] if rev else candidate["samples_3d"])[-1]

        points_3d: list[list[float]] = []
        ordered_indices: list[int] = []
        exact_length = 0.0
        for edge, rev in ordered:
            samples = edge["samples_3d"][::-1] if rev else edge["samples_3d"]
            points_3d.extend(samples if not points_3d else samples[1:])
            ordered_indices.append(edge["index"])
            exact_length += edge["length_exact"]

        closed = len(points_3d) > 2 and endpoint_matches(points_3d[0], points_3d[-1])
        if closed:
            points_3d[-1] = list(points_3d[0])
        points_2d = [_plane_coordinates(pt, origin, x_axis, y_axis) for pt in points_3d]

        contours.append(
            {
                "index": len(contours),
                "edge_indices": ordered_indices,
                "closed": closed,
                "samples_3d": points_3d,
                "samples_2d": points_2d,
                "length_exact": exact_length,
                "length_sampled": _sample_length(points_3d),
                "area": _polygon_area(points_2d) if closed else None,
            }
        )
    return contours


def _classify_closed_contours(contours: list[dict[str, Any]]) -> tuple[bool, float | None]:
    if not contours:
        return False, None

    closed = [c for c in contours if c["closed"] and c["area"] is not None]
    for contour in closed:
        pts = np.asarray(contour["samples_2d"][:-1], dtype=float)
        if len(pts) >= 2:
            probe_indices = sorted({0, len(pts) // 3, (2 * len(pts)) // 3})
            probes = [
                (0.5 * (pts[i] + pts[(i + 1) % len(pts)])).tolist()
                for i in probe_indices
            ]
        else:
            probes = [pts[0].tolist()]

        nesting_depth = 0
        for other in closed:
            if other is contour or other["area"] <= contour["area"]:
                continue
            votes = sum(1 for probe in probes if _point_in_polygon(probe, other["samples_2d"]))
            if votes * 2 > len(probes):
                nesting_depth += 1

        contour["nesting_depth"] = nesting_depth
        contour["role"] = "material" if nesting_depth % 2 == 0 else "hole"

    has_open = any(not c["closed"] for c in contours)
    if has_open or not closed:
        return False, None

    net_area = float(
        sum(c["area"] if c["role"] == "material" else -c["area"] for c in closed)
    )
    if not math.isfinite(net_area) or net_area < 0.0:
        return False, None
    return True, net_area


def _wire_contour(contour: Mapping[str, Any]) -> dict[str, Any]:
    wire: dict[str, Any] = {
        "index": int(contour["index"]),
        "closed": bool(contour["closed"]),
        "area": float(contour["area"]) if contour["closed"] and contour["area"] is not None else None,
        "samples_3d": contour["samples_3d"],
    }
    if wire["closed"] and "role" in contour:
        wire["role"] = contour["role"]
    return wire


def _build_classified_result(
    *,
    section_status: SectionStatus,
    plane_info: dict[str, Any],
    raw_edge_count: int | None,
    raw_vertex_count: int | None,
    contours: list[dict[str, Any]],
    edges: list[dict[str, Any]],
    dropped_edges: list[dict[str, Any]],
    area_valid: bool,
    material_area: float | None,
    budget: _SamplingBudget,
    max_chord_error_bound_mm: float,
    message: str | None = None,
) -> dict[str, Any]:
    ok = section_status in ("ready", "empty")
    wire_contours = [_wire_contour(c) for c in contours] if section_status == "ready" else []
    closed_count = sum(1 for c in wire_contours if c["closed"])
    open_count = sum(1 for c in wire_contours if not c["closed"])
    total_points = sum(len(edge["samples_3d"]) for edge in edges)
    max_edge_points = max((len(edge["samples_3d"]) for edge in edges), default=0)

    result: dict[str, Any] = {
        "ok": ok,
        "section_status": section_status,
        "http_status": _HTTP_STATUS_BY_SECTION_STATUS[section_status],
        "contours": wire_contours,
        "area_valid": bool(area_valid) if section_status == "ready" else False,
        "material_area": float(material_area) if (section_status == "ready" and area_valid and material_area is not None) else None,
        "raw_edge_count": raw_edge_count,
        "raw_vertex_count": raw_vertex_count,
        "plane": plane_info,
        "edge_count": len(edges) if section_status == "ready" else 0,
        "closed_contour_count": closed_count,
        "open_contour_count": open_count,
        "edges": edges if section_status == "ready" else [],
        "dropped_edges": dropped_edges,
        "sampling_stats": {
            "total_evaluations": budget.total_evaluations,
            "total_output_points": total_points if section_status == "ready" else 0,
            "max_edge_points": max_edge_points if section_status == "ready" else 0,
            "max_chord_error_bound_mm": max_chord_error_bound_mm if section_status == "ready" else 0.0,
            "max_points_per_edge": budget.max_points_per_edge,
            "max_total_evaluations": budget.max_total_evaluations,
        },
    }
    if not ok:
        result["error_code"] = section_status
        result["message"] = message or f"Section failed with status '{section_status}'"
    return result


def compute_section_contours(
    shape: Any,
    origin_mm: Sequence[float],
    normal: Sequence[float],
    *,
    samples_per_edge: int | None = None,
    max_chord_error_mm: float | None = None,
    tolerance: float = DEFAULT_SECTION_TOLERANCE,
    connection_tolerance: float | None = None,
    max_points_per_edge: int = DEFAULT_MAX_POINTS_PER_EDGE,
    max_total_evaluations: int = DEFAULT_MAX_TOTAL_EVALUATIONS,
) -> dict[str, Any]:
    """Compute exact single-part section contours with raw pre-filter counts and budget limits."""
    plane_origin = _validate_vec3(origin_mm, "origin_mm")
    plane_normal = _validate_vec3(normal, "normal")
    origin, unit_normal, x_axis, y_axis = _plane_basis(plane_origin, plane_normal)

    tol = _validate_positive_finite(tolerance, "tolerance", error_code="invalid_request")
    conn_tol = (
        tol
        if connection_tolerance is None
        else _validate_positive_finite(
            connection_tolerance, "connection_tolerance", error_code="invalid_request"
        )
    )
    validated_samples, validated_chord, edge_cap, eval_cap = _validate_sampling_params(
        samples_per_edge,
        max_chord_error_mm,
        max_points_per_edge,
        max_total_evaluations,
    )

    source = _resolve_source_shape(shape)
    budget = _SamplingBudget(max_points_per_edge=edge_cap, max_total_evaluations=eval_cap)
    plane_info = {
        "origin": origin.tolist(),
        "normal": unit_normal.tolist(),
        "x_direction": x_axis.tolist(),
        "y_direction": y_axis.tolist(),
    }

    try:
        section_shape, raw_edge_count, raw_vertex_count = _run_raw_section(
            source, origin, unit_normal, tol
        )
    except Exception as exc:
        return _build_classified_result(
            section_status="solve_failed",
            plane_info=plane_info,
            raw_edge_count=None,
            raw_vertex_count=None,
            contours=[],
            edges=[],
            dropped_edges=[],
            area_valid=False,
            material_area=None,
            budget=budget,
            max_chord_error_bound_mm=0.0,
            message=f"OpenCascade section operation failed: {exc}",
        )

    if raw_edge_count == 0:
        if raw_vertex_count == 0:
            return _build_classified_result(
                section_status="empty",
                plane_info=plane_info,
                raw_edge_count=0,
                raw_vertex_count=0,
                contours=[],
                edges=[],
                dropped_edges=[],
                area_valid=False,
                material_area=None,
                budget=budget,
                max_chord_error_bound_mm=0.0,
            )
        return _build_classified_result(
            section_status="contact_only",
            plane_info=plane_info,
            raw_edge_count=0,
            raw_vertex_count=raw_vertex_count,
            contours=[],
            edges=[],
            dropped_edges=[],
            area_valid=False,
            material_area=None,
            budget=budget,
            max_chord_error_bound_mm=0.0,
            message=f"Section plane touched {raw_vertex_count} vertex(es) with no intersection edges",
        )

    edge_map = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(section_shape, TopAbs_EDGE, edge_map)

    edges: list[dict[str, Any]] = []
    dropped_edges: list[dict[str, Any]] = []
    non_degenerate_dropped = 0
    max_chord_bound = 0.0

    for map_idx in range(1, edge_map.Extent() + 1):
        edge = TopoDS.Edge_s(edge_map.FindKey(map_idx))
        raw_index = map_idx - 1
        if BRep_Tool.Degenerated_s(edge):
            dropped_edges.append({"raw_index": raw_index, "reason": "degenerated"})
            continue
        try:
            samples, curve_name, chord_bound = _sample_section_edge(
                edge,
                validated_samples,
                validated_chord,
                budget,
            )
        except _BudgetExceededError as exc:
            return _build_classified_result(
                section_status="budget_exceeded",
                plane_info=plane_info,
                raw_edge_count=raw_edge_count,
                raw_vertex_count=raw_vertex_count,
                contours=[],
                edges=[],
                dropped_edges=dropped_edges,
                area_valid=False,
                material_area=None,
                budget=budget,
                max_chord_error_bound_mm=0.0,
                message=str(exc),
            )
        except _PrecisionUnmetError as exc:
            return _build_classified_result(
                section_status="precision_unmet",
                plane_info=plane_info,
                raw_edge_count=raw_edge_count,
                raw_vertex_count=raw_vertex_count,
                contours=[],
                edges=[],
                dropped_edges=dropped_edges,
                area_valid=False,
                material_area=None,
                budget=budget,
                max_chord_error_bound_mm=0.0,
                message=str(exc),
            )

        if len(samples) < 2:
            non_degenerate_dropped += 1
            dropped_edges.append({"raw_index": raw_index, "reason": "insufficient_samples"})
            continue

        max_chord_bound = max(max_chord_bound, chord_bound)
        edges.append(
            {
                "index": raw_index,
                "curve_type": curve_name,
                "sample_count": len(samples),
                "samples_3d": samples,
                "samples_2d": [_plane_coordinates(pt, origin, x_axis, y_axis) for pt in samples],
                "length_exact": _linear_length(edge),
                "length_sampled": _sample_length(samples),
                "max_chord_error_bound_mm": chord_bound,
            }
        )

    if not edges:
        reasons = ", ".join(sorted({item["reason"] for item in dropped_edges})) or "filtered"
        return _build_classified_result(
            section_status="filtered_empty",
            plane_info=plane_info,
            raw_edge_count=raw_edge_count,
            raw_vertex_count=raw_vertex_count,
            contours=[],
            edges=[],
            dropped_edges=dropped_edges,
            area_valid=False,
            material_area=None,
            budget=budget,
            max_chord_error_bound_mm=0.0,
            message=f"All {raw_edge_count} raw intersection edge(s) were discarded ({reasons})",
        )

    if non_degenerate_dropped > 0:
        return _build_classified_result(
            section_status="incomplete",
            plane_info=plane_info,
            raw_edge_count=raw_edge_count,
            raw_vertex_count=raw_vertex_count,
            contours=[],
            edges=[],
            dropped_edges=dropped_edges,
            area_valid=False,
            material_area=None,
            budget=budget,
            max_chord_error_bound_mm=0.0,
            message=(
                f"{non_degenerate_dropped} of {raw_edge_count} raw intersection edge(s) "
                "could not be sampled completely"
            ),
        )

    contours = _assemble_contours(edges, conn_tol, origin, x_axis, y_axis)
    area_valid, material_area = _classify_closed_contours(contours)
    return _build_classified_result(
        section_status="ready",
        plane_info=plane_info,
        raw_edge_count=raw_edge_count,
        raw_vertex_count=raw_vertex_count,
        contours=contours,
        edges=edges,
        dropped_edges=dropped_edges,
        area_valid=area_valid,
        material_area=material_area,
        budget=budget,
        max_chord_error_bound_mm=max_chord_bound,
    )


def format_section_reply(
    result: Mapping[str, Any],
    identity: Mapping[str, Any],
    *,
    diagnostics: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Attach formal request identity to a classified S-01 result matching inspection-http-1."""
    payload: dict[str, Any] = {}
    for field in (*_QUERY_IDENTITY_FIELDS, *_SECTION_IDENTITY_FIELDS):
        payload[field] = identity[field]
    if diagnostics:
        for field in _DIAGNOSTIC_IDENTITY_FIELDS:
            if field in diagnostics and diagnostics[field] is not None:
                payload[field] = diagnostics[field]

    payload["ok"] = bool(result["ok"])
    payload["section_status"] = result["section_status"]
    payload["contours"] = result["contours"]
    payload["area_valid"] = bool(result["area_valid"])
    payload["material_area"] = result["material_area"]
    payload["raw_edge_count"] = result["raw_edge_count"]
    payload["raw_vertex_count"] = result["raw_vertex_count"]
    if not payload["ok"]:
        payload["error_code"] = result["error_code"]
        payload["message"] = result["message"]
    return payload
