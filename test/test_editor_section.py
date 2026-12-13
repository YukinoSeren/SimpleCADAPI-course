"""Unit and P0 geometry acceptance tests for S-01 single-part exact sectioning."""

from __future__ import annotations

import math
import sys
from pathlib import Path
from unittest.mock import patch

import numpy as np
import pytest

from simplecadapi._cpp.occt.BRepAdaptor import BRepAdaptor_Curve
from simplecadapi._cpp.occt.BRepAlgoAPI import BRepAlgoAPI_Cut, BRepAlgoAPI_Section
from simplecadapi._cpp.occt.BRepBuilderAPI import (
    BRepBuilderAPI_MakeEdge,
    BRepBuilderAPI_MakeFace,
    BRepBuilderAPI_MakeWire,
)
from simplecadapi._cpp.occt.BRepPrimAPI import (
    BRepPrimAPI_MakeCylinder,
    BRepPrimAPI_MakePrism,
    BRepPrimAPI_MakeSphere,
)
from simplecadapi._cpp.occt.Geom import Geom_BezierCurve
from simplecadapi._cpp.occt.TColgp import TColgp_Array1OfPnt
from simplecadapi._cpp.occt.TopAbs import TopAbs_EDGE
from simplecadapi._cpp.occt.TopExp import TopExp
from simplecadapi._cpp.occt.TopTools import TopTools_IndexedMapOfShape
from simplecadapi._cpp.occt.TopoDS import TopoDS, TopoDS_Builder, TopoDS_Compound
from simplecadapi._cpp.occt.gp import gp_Ax2, gp_Dir, gp_Elips, gp_Pln, gp_Pnt, gp_Vec
from simplecadapi.editor import section as section_mod
from simplecadapi.editor.inspection_contracts import (
    inspection_reply_matches,
    is_inspection_payload,
)
from simplecadapi.editor.section import (
    SectionInputError,
    compute_section_contours,
    format_section_reply,
)

REPO_ROOT = Path(__file__).resolve().parents[1]
U_LINK_DIR = REPO_ROOT / "examples" / "u_link_motor_mount"

_SAMPLE_IDENTITY = {
    "server_instance_id": "editor-1",
    "activation_epoch": 3,
    "kernel_epoch": 2,
    "binding_id": "binding-8",
    "request_id": 7,
    "occurrence_key": "occ/root/target",
    "section_session_id": "section-1",
    "plane_revision": 4,
}


def _assert_valid_section_reply(result: dict, expected_status: str) -> dict:
    assert result["section_status"] == expected_status
    issued = {
        **_SAMPLE_IDENTITY,
        "origin_mm": result["plane"]["origin"],
        "normal": result["plane"]["normal"],
    }
    reply = format_section_reply(result, _SAMPLE_IDENTITY)
    assert is_inspection_payload("section_request", issued)
    assert is_inspection_payload("section_reply", reply)
    assert inspection_reply_matches(issued, issued, reply)
    return reply


def _point_to_polyline_distance(point: np.ndarray, polyline: np.ndarray) -> float:
    starts = polyline[:-1]
    ends = polyline[1:]
    segs = ends - starts
    seg_sq = np.sum(segs * segs, axis=1)
    safe_sq = np.where(seg_sq > 1e-24, seg_sq, 1.0)
    t = np.sum((point - starts) * segs, axis=1) / safe_sq
    t = np.clip(t, 0.0, 1.0)
    proj = starts + t[:, None] * segs
    dists = np.linalg.norm(point - proj, axis=1)
    return float(np.min(dists))


def _dense_max_chord_error(shape, origin, normal, polyline_points: list[list[float]], probes: int = 800) -> float:
    pln = gp_Pln(gp_Pnt(*origin), gp_Dir(*normal))
    op = BRepAlgoAPI_Section(shape, pln, False)
    op.SetNonDestructive(True)
    op.SetFuzzyValue(1e-7)
    op.Build()
    assert op.IsDone()
    emap = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(op.Shape(), TopAbs_EDGE, emap)
    assert emap.Extent() >= 1
    poly = np.asarray(polyline_points, dtype=float)
    worst = 0.0
    for idx in range(1, emap.Extent() + 1):
        edge = TopoDS.Edge_s(emap.FindKey(idx))
        curve = BRepAdaptor_Curve(edge)
        for u in np.linspace(float(curve.FirstParameter()), float(curve.LastParameter()), probes):
            pt = curve.Value(float(u))
            p = np.asarray([pt.X(), pt.Y(), pt.Z()], dtype=float)
            worst = max(worst, _point_to_polyline_distance(p, poly))
    return worst


@pytest.fixture(scope="module")
def tube_shape():
    return BRepAlgoAPI_Cut(
        BRepPrimAPI_MakeCylinder(20.0, 60.0).Shape(),
        BRepPrimAPI_MakeCylinder(12.0, 60.0).Shape(),
    ).Shape()


@pytest.fixture(scope="module")
def ellipse_prism_shape():
    axis = gp_Ax2(gp_Pnt(0.0, 0.0, 0.0), gp_Dir(0.0, 0.0, 1.0))
    edge = BRepBuilderAPI_MakeEdge(gp_Elips(axis, 20.0, 10.0)).Edge()
    wire = BRepBuilderAPI_MakeWire(edge).Wire()
    face = BRepBuilderAPI_MakeFace(wire).Face()
    return BRepPrimAPI_MakePrism(face, gp_Vec(0.0, 0.0, 12.0)).Shape()


@pytest.fixture(scope="module")
def non_constant_speed_prism_shape():
    """Closed prism whose curved side is a cubic Bezier with heavily skewed speed."""
    poles = TColgp_Array1OfPnt(1, 4)
    # Clustered control points near start create strongly non-constant speed and S-like inflection.
    poles.SetValue(1, gp_Pnt(0.0, 0.0, 0.0))
    poles.SetValue(2, gp_Pnt(1.0, 14.0, 0.0))
    poles.SetValue(3, gp_Pnt(39.0, -10.0, 0.0))
    poles.SetValue(4, gp_Pnt(40.0, 0.0, 0.0))
    bezier = Geom_BezierCurve(poles)

    e1 = BRepBuilderAPI_MakeEdge(bezier).Edge()
    e2 = BRepBuilderAPI_MakeEdge(gp_Pnt(40.0, 0.0, 0.0), gp_Pnt(40.0, 20.0, 0.0)).Edge()
    e3 = BRepBuilderAPI_MakeEdge(gp_Pnt(40.0, 20.0, 0.0), gp_Pnt(0.0, 20.0, 0.0)).Edge()
    e4 = BRepBuilderAPI_MakeEdge(gp_Pnt(0.0, 20.0, 0.0), gp_Pnt(0.0, 0.0, 0.0)).Edge()
    wire_builder = BRepBuilderAPI_MakeWire()
    for edge in (e1, e2, e3, e4):
        wire_builder.Add(edge)
    wire = wire_builder.Wire()
    face = BRepBuilderAPI_MakeFace(wire).Face()
    return BRepPrimAPI_MakePrism(face, gp_Vec(0.0, 0.0, 10.0)).Shape()


@pytest.fixture(scope="module")
def u_link_part():
    import simplecadapi as scad

    path_str = str(U_LINK_DIR)
    saved_modules = {name: sys.modules.pop(name, None) for name in ("common", "dimensions")}
    inserted = path_str not in sys.path
    if inserted:
        sys.path.insert(0, path_str)
    try:
        return scad.use(str(U_LINK_DIR / "u_link.py"))
    finally:
        if inserted and path_str in sys.path:
            sys.path.remove(path_str)
        for name, previous in saved_modules.items():
            if previous is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = previous


def test_tube_default_and_chord_error_precision(tube_shape):
    # Default 64-point circle sampling at z = 30 mm
    default_res = compute_section_contours(tube_shape, (0.0, 0.0, 30.0), (0.0, 0.0, 1.0))
    _assert_valid_section_reply(default_res, "ready")
    assert default_res["ok"] is True
    assert default_res["http_status"] == 200
    assert default_res["raw_edge_count"] == 2
    assert default_res["raw_vertex_count"] == 2
    assert default_res["edge_count"] == 2
    assert default_res["closed_contour_count"] == 2
    assert default_res["open_contour_count"] == 0
    assert default_res["area_valid"] is True

    roles = sorted(c["role"] for c in default_res["contours"])
    assert roles == ["hole", "material"]
    expected_area = math.pi * (20.0**2 - 12.0**2)
    assert abs(default_res["material_area"] - expected_area) < 2.0

    outer_edge = max(default_res["edges"], key=lambda e: e["length_exact"])
    assert outer_edge["sample_count"] == 64
    assert abs(outer_edge["length_exact"] - math.tau * 20.0) <= 0.01
    assert abs(outer_edge["max_chord_error_bound_mm"] - 20.0 * (1.0 - math.cos(math.pi / 63.0))) < 1e-6

    # Analytical chord error target: 0.01 mm -> outer circle needs 101 points (sag ~= 0.00987 mm)
    precise_res = compute_section_contours(
        tube_shape,
        (0.0, 0.0, 30.0),
        (0.0, 0.0, 1.0),
        max_chord_error_mm=0.01,
    )
    _assert_valid_section_reply(precise_res, "ready")
    outer_precise = max(precise_res["edges"], key=lambda e: e["length_exact"])
    inner_precise = min(precise_res["edges"], key=lambda e: e["length_exact"])
    assert outer_precise["sample_count"] == 101
    assert outer_precise["max_chord_error_bound_mm"] <= 0.01
    assert inner_precise["max_chord_error_bound_mm"] <= 0.01
    assert abs(outer_precise["length_exact"] - math.tau * 20.0) <= 0.01
    assert abs(inner_precise["length_exact"] - math.tau * 12.0) <= 0.01

    # Verify all sampled points lie on exact analytical radii within 1e-6 mm
    for contour in precise_res["contours"]:
        pts = np.asarray(contour["samples_3d"], dtype=float)
        radii = np.hypot(pts[:, 0], pts[:, 1])
        target_r = 20.0 if contour["role"] == "material" else 12.0
        assert float(np.max(np.abs(radii - target_r))) <= 1e-6
        assert float(np.max(np.abs(pts[:, 2] - 30.0))) <= 1e-6


def test_tube_oblique_cut_produces_analytic_ellipse_within_chord_error(tube_shape):
    # 45-degree oblique plane through z=30 cuts cylindrical faces into exact ellipses
    res = compute_section_contours(
        tube_shape,
        (0.0, 0.0, 30.0),
        (0.0, 1.0, 1.0),
        max_chord_error_mm=0.01,
    )
    _assert_valid_section_reply(res, "ready")
    assert res["closed_contour_count"] == 2
    assert res["open_contour_count"] == 0
    assert res["area_valid"] is True
    assert res["sampling_stats"]["max_chord_error_bound_mm"] <= 0.01
    expected_oblique_area = math.pi * (20.0**2 - 12.0**2) * math.sqrt(2.0)
    assert abs(res["material_area"] - expected_oblique_area) < 1.0


def test_ellipse_prism_adaptive_subdivision_meets_001mm_chord_error(ellipse_prism_shape):
    res = compute_section_contours(
        ellipse_prism_shape,
        (0.0, 0.0, 6.0),
        (0.0, 0.0, 1.0),
        max_chord_error_mm=0.01,
    )
    _assert_valid_section_reply(res, "ready")
    assert res["raw_edge_count"] == 1
    assert res["closed_contour_count"] == 1
    assert res["open_contour_count"] == 0
    assert res["area_valid"] is True
    assert res["sampling_stats"]["max_chord_error_bound_mm"] <= 0.01

    pts = res["contours"][0]["samples_3d"]
    actual_err = _dense_max_chord_error(
        ellipse_prism_shape, (0.0, 0.0, 6.0), (0.0, 0.0, 1.0), pts, probes=1000
    )
    assert actual_err <= 0.01
    expected_area = math.pi * 20.0 * 10.0
    assert abs(res["material_area"] - expected_area) < 1.0


def test_non_constant_speed_bezier_subdivision_meets_chord_error(non_constant_speed_prism_shape):
    res = compute_section_contours(
        non_constant_speed_prism_shape,
        (0.0, 0.0, 5.0),
        (0.0, 0.0, 1.0),
        max_chord_error_mm=0.01,
    )
    _assert_valid_section_reply(res, "ready")
    assert res["closed_contour_count"] == 1
    assert res["open_contour_count"] == 0
    assert res["area_valid"] is True
    assert res["sampling_stats"]["max_chord_error_bound_mm"] <= 0.01

    # Verify true dense distance from the skewed Bezier curve to the output polyline <= 0.01 mm
    actual_err = _dense_max_chord_error(
        non_constant_speed_prism_shape,
        (0.0, 0.0, 5.0),
        (0.0, 0.0, 1.0),
        res["contours"][0]["samples_3d"],
        probes=1000,
    )
    assert actual_err <= 0.01


def test_u_link_complex_part_closed_open_and_empty_sections(u_link_part):
    # x = 0: clean closed contour on u_link upper body
    x0_res = compute_section_contours(
        u_link_part, (0.0, 0.0, 0.0), (1.0, 0.0, 0.0), max_chord_error_mm=0.01
    )
    _assert_valid_section_reply(x0_res, "ready")
    assert x0_res["closed_contour_count"] >= 1
    assert x0_res["sampling_stats"]["max_chord_error_bound_mm"] <= 0.01

    # z = 0 and y = 2.5: coplanar/chamfer junctions produce open contours -> area_valid=False
    for origin, normal in [((0.0, 0.0, 0.0), (0.0, 0.0, 1.0)), ((0.0, 2.5, 0.0), (0.0, 1.0, 0.0))]:
        res = compute_section_contours(u_link_part, origin, normal, max_chord_error_mm=0.01)
        reply = _assert_valid_section_reply(res, "ready")
        assert res["open_contour_count"] >= 1
        assert res["area_valid"] is False
        assert res["material_area"] is None
        for contour in reply["contours"]:
            if not contour["closed"]:
                assert contour["area"] is None
                assert "role" not in contour

    # z = 100: outside u_link -> true empty (0/0)
    empty_res = compute_section_contours(u_link_part, (0.0, 0.0, 100.0), (0.0, 0.0, 1.0))
    _assert_valid_section_reply(empty_res, "empty")
    assert empty_res["raw_edge_count"] == 0
    assert empty_res["raw_vertex_count"] == 0


def test_true_empty_vs_contact_only_vs_filtered_empty_vs_incomplete(tube_shape):
    # True empty on both sides of tube (full-keep z=-5, full-clip z=+65)
    for z in (-5.0, 65.0):
        res = compute_section_contours(tube_shape, (0.0, 0.0, z), (0.0, 0.0, 1.0))
        _assert_valid_section_reply(res, "empty")
        assert res["ok"] is True
        assert res["http_status"] == 200
        assert res["raw_edge_count"] == 0
        assert res["raw_vertex_count"] == 0
        assert res["contours"] == []
        assert res["area_valid"] is False
        assert res["material_area"] is None

    # Sphere tangent point contact -> contact_only (raw edges=0, raw vertices=1)
    sphere = BRepPrimAPI_MakeSphere(20.0).Shape()
    contact = compute_section_contours(sphere, (0.0, 0.0, 20.0), (0.0, 0.0, 1.0))
    _assert_valid_section_reply(contact, "contact_only")
    assert contact["ok"] is False
    assert contact["http_status"] == 422
    assert contact["error_code"] == "contact_only"
    assert contact["raw_edge_count"] == 0
    assert contact["raw_vertex_count"] == 1
    assert contact["contours"] == []

    # Filtered empty: raw intersection has 2 edges, all dropped during sampling
    with patch.object(section_mod, "_sample_section_edge", return_value=([], "Circle", 0.0)):
        filtered = compute_section_contours(tube_shape, (0.0, 0.0, 30.0), (0.0, 0.0, 1.0))
    _assert_valid_section_reply(filtered, "filtered_empty")
    assert filtered["ok"] is False
    assert filtered["http_status"] == 422
    assert filtered["error_code"] == "filtered_empty"
    assert filtered["raw_edge_count"] == 2
    assert filtered["contours"] == []
    assert len(filtered["dropped_edges"]) == 2

    # Incomplete: 1 of 2 raw edges fails sampling while the other succeeds
    real_sampler = section_mod._sample_section_edge
    calls = {"n": 0}

    def drop_second(edge, samples_per_edge, max_chord_error_mm, budget):
        calls["n"] += 1
        if calls["n"] == 2:
            return [], "Circle", 0.0
        return real_sampler(edge, samples_per_edge, max_chord_error_mm, budget)

    with patch.object(section_mod, "_sample_section_edge", side_effect=drop_second):
        incomplete = compute_section_contours(tube_shape, (0.0, 0.0, 30.0), (0.0, 0.0, 1.0))
    _assert_valid_section_reply(incomplete, "incomplete")
    assert incomplete["ok"] is False
    assert incomplete["http_status"] == 422
    assert incomplete["error_code"] == "incomplete"
    assert incomplete["raw_edge_count"] == 2
    assert incomplete["contours"] == []


def test_budget_exceeded_precision_unmet_and_solve_failed(tube_shape, ellipse_prism_shape):
    # 1. Global evaluation budget exhausted before completing sampling
    low_budget = compute_section_contours(
        tube_shape,
        (0.0, 0.0, 30.0),
        (0.0, 0.0, 1.0),
        samples_per_edge=64,
        max_total_evaluations=50,
    )
    _assert_valid_section_reply(low_budget, "budget_exceeded")
    assert low_budget["ok"] is False
    assert low_budget["http_status"] == 422
    assert low_budget["raw_edge_count"] == 2
    assert low_budget["sampling_stats"]["total_evaluations"] <= 50

    # 2. Per-edge point cap exceeded before allocation (101 > 32)
    edge_cap = compute_section_contours(
        tube_shape,
        (0.0, 0.0, 30.0),
        (0.0, 0.0, 1.0),
        max_chord_error_mm=0.01,
        max_points_per_edge=32,
    )
    _assert_valid_section_reply(edge_cap, "budget_exceeded")
    assert edge_cap["sampling_stats"]["total_evaluations"] == 0

    # 3. Multi-cylinder compound exceeding a moderate budget still stops cleanly
    builder = TopoDS_Builder()
    compound = TopoDS_Compound()
    builder.MakeCompound(compound)
    for idx in range(20):
        axis = gp_Ax2(gp_Pnt(idx * 50.0, 0.0, 0.0), gp_Dir(0.0, 0.0, 1.0))
        builder.Add(compound, BRepPrimAPI_MakeCylinder(axis, 20.0, 60.0).Shape())
    compound_over = compute_section_contours(
        compound,
        (0.0, 0.0, 30.0),
        (0.0, 0.0, 1.0),
        samples_per_edge=64,
        max_total_evaluations=500,
    )
    _assert_valid_section_reply(compound_over, "budget_exceeded")
    assert compound_over["raw_edge_count"] == 20
    assert compound_over["sampling_stats"]["total_evaluations"] <= 500

    # 4. Tiny chord error below certifiable floor -> precision_unmet
    tiny_tol = compute_section_contours(
        ellipse_prism_shape,
        (0.0, 0.0, 6.0),
        (0.0, 0.0, 1.0),
        max_chord_error_mm=1.0e-12,
    )
    _assert_valid_section_reply(tiny_tol, "precision_unmet")
    assert tiny_tol["ok"] is False
    assert tiny_tol["http_status"] == 422
    assert tiny_tol["error_code"] == "precision_unmet"

    # 5. Curve failing subdivision depth before meeting target -> precision_unmet
    with patch.object(section_mod, "_MAX_SUBDIVISION_DEPTH", 1):
        depth_unmet = compute_section_contours(
            ellipse_prism_shape,
            (0.0, 0.0, 6.0),
            (0.0, 0.0, 1.0),
            max_chord_error_mm=0.001,
        )
    _assert_valid_section_reply(depth_unmet, "precision_unmet")

    # 6. OCCT solver failure -> solve_failed (HTTP 500, raw counts None)
    with patch.object(section_mod, "_run_raw_section", side_effect=RuntimeError("boom")):
        failed = compute_section_contours(tube_shape, (0.0, 0.0, 30.0), (0.0, 0.0, 1.0))
    _assert_valid_section_reply(failed, "solve_failed")
    assert failed["ok"] is False
    assert failed["http_status"] == 500
    assert failed["error_code"] == "solve_failed"
    assert failed["raw_edge_count"] is None
    assert failed["raw_vertex_count"] is None

    # 7. Subsequent valid query after failures still succeeds cleanly
    followup = compute_section_contours(tube_shape, (0.0, 0.0, 30.0), (0.0, 0.0, 1.0))
    _assert_valid_section_reply(followup, "ready")


@pytest.mark.parametrize(
    ("kwargs", "expected_code"),
    [
        ({"origin_mm": (0.0, 0.0), "normal": (0.0, 0.0, 1.0)}, "invalid_plane"),
        ({"origin_mm": (float("nan"), 0.0, 0.0), "normal": (0.0, 0.0, 1.0)}, "invalid_plane"),
        ({"origin_mm": (0.0, 0.0, 30.0), "normal": (0.0, 0.0, 0.0)}, "invalid_plane"),
        ({"origin_mm": (0.0, 0.0, 30.0), "normal": (0.0, float("inf"), 1.0)}, "invalid_plane"),
        ({"origin_mm": (0.0, 0.0, 30.0), "normal": (0.0, 0.0, 1.0), "samples_per_edge": 3}, "invalid_request"),
        ({"origin_mm": (0.0, 0.0, 30.0), "normal": (0.0, 0.0, 1.0), "samples_per_edge": 4097}, "invalid_request"),
        ({"origin_mm": (0.0, 0.0, 30.0), "normal": (0.0, 0.0, 1.0), "samples_per_edge": 64.5}, "invalid_request"),
        ({"origin_mm": (0.0, 0.0, 30.0), "normal": (0.0, 0.0, 1.0), "samples_per_edge": True}, "invalid_request"),
        ({"origin_mm": (0.0, 0.0, 30.0), "normal": (0.0, 0.0, 1.0), "max_chord_error_mm": 0.0}, "invalid_request"),
        ({"origin_mm": (0.0, 0.0, 30.0), "normal": (0.0, 0.0, 1.0), "max_chord_error_mm": -0.01}, "invalid_request"),
        ({"origin_mm": (0.0, 0.0, 30.0), "normal": (0.0, 0.0, 1.0), "max_chord_error_mm": float("inf")}, "invalid_request"),
    ],
)
def test_invalid_inputs_rejected_before_occt_or_allocation(tube_shape, kwargs, expected_code):
    with patch.object(section_mod, "_run_raw_section") as run_section:
        with pytest.raises(SectionInputError) as exc_info:
            compute_section_contours(tube_shape, **kwargs)
    assert exc_info.value.error_code == expected_code
    run_section.assert_not_called()
