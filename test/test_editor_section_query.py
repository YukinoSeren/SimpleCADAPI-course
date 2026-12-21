"""Formal section HTTP requests on published native scenes and the shared kernel queue."""

from __future__ import annotations

import json
import math
import sys
import tempfile
from dataclasses import replace
from unittest.mock import DEFAULT, patch

import pytest

pytest.importorskip("starlette")

from test_editor_publish_state import ServerCase
from test_instance_binding import U_LINK, own_local_modules, twins_scene

import simplecadapi as scad
from simplecadapi.editor import section, section_query
from simplecadapi.editor.inspection_contracts import inspection_reply_matches, is_inspection_payload
from simplecadapi.editor.server import CLIENT_SESSION_HEADER
from simplecadapi.runtime import live
from simplecadapi.scene import preview

ROUTE = "/api/section/contours"
PLANE = {"origin_mm": [0, 0, 30], "normal": [0, 0, 2]}


def tube_scene():
    stock = scad.make_cylinder_rsolid(20, 60)
    bore = scad.make_cylinder_rsolid(12, 62, bottom_face_center=(0, 0, -1))
    return preview.compile_preview(scad.make_part_rpart("tube", scad.cut_rsolid(stock, bore)))


def assert_counts(reply, status, edges, vertices):
    assert reply["section_status"] == status
    assert (reply["raw_edge_count"], reply["raw_vertex_count"]) == (edges, vertices)
    assert reply["ok"] == (status in ("ready", "empty"))
    if status != "ready":
        assert reply["contours"] == [] and not reply["area_valid"] and reply["material_area"] is None
    if not reply["ok"]:
        assert reply["error_code"] == status and reply["message"]


class SectionQueryTest(ServerCase):
    def setUp(self):
        super().setUp()
        self.addCleanup(live.forget_bindings)
        self.kernel.binds = True
        self.kernel.section_query = self.kernel.bridge.section_query
        self.number = 0
        self.open()

    def publish(self, scene):
        self.kernel.scene = scene
        self.settle()
        state = self.state.publish.current
        return {
            "server_instance_id": state.server_instance_id,
            "activation_epoch": state.activation_epoch,
            "kernel_epoch": state.kernel_epoch,
            "binding_id": state.binding_id,
            "occurrence_key": scene.nodes[0].occurrence_key,
            "section_session_id": "cut-1",
            "plane_revision": 5,
        }

    def query(self, identity, status=200, **options):
        self.number += 1
        request = {**identity, **PLANE, **options, "request_id": self.number}
        response = self.client.post(ROUTE, json=request, headers={CLIENT_SESSION_HEADER: "page-A"})
        assert response.status_code == status, response.text
        reply = response.json()
        assert is_inspection_payload("section_reply", reply)
        assert inspection_reply_matches(request, request, reply)
        assert all(reply[key] == request[key] for key in (*identity, "request_id"))
        return reply

    def refused(self, identity, code, status=409):
        reply = self.query(identity, status)
        assert not reply["ok"] and reply["error_code"] == code and reply["message"], reply
        assert "contours" not in reply and "material_area" not in reply

    def test_real_tube_at_middle_and_beyond_both_ends(self):
        identity = self.publish(tube_scene())
        reply = self.query(identity, max_chord_error_mm=0.01)
        assert_counts(reply, "ready", 2, 2)
        rings = reply["contours"]
        assert sorted(ring["role"] for ring in rings) == ["hole", "material"]
        assert all(ring["closed"] for ring in rings)
        assert all(point[2] == pytest.approx(30) for ring in rings for point in ring["samples_3d"])
        assert max(len(ring["samples_3d"]) for ring in rings) >= 100
        assert reply["area_valid"] and reply["material_area"] == pytest.approx(math.pi * (20**2 - 12**2), abs=2)
        for revision, z in enumerate((-5, 65), start=6):
            empty = self.query(identity, origin_mm=[0, 0, z], plane_revision=revision)
            assert_counts(empty, "empty", 0, 0)

    def test_real_open_u_link_keeps_open_contours_and_no_area(self):
        with own_local_modules(U_LINK), patch.object(sys, "path", [str(U_LINK.parent), *sys.path]):
            part = scad.use(str(U_LINK.with_name("u_link.py")))
        identity = self.publish(preview.compile_preview(part))
        reply = self.query(identity, origin_mm=[0, 0, 0], max_chord_error_mm=0.01)
        assert reply["section_status"] == "ready" and not reply["area_valid"] and reply["material_area"] is None
        opened = [contour for contour in reply["contours"] if not contour["closed"]]
        assert opened and all(c["area"] is None and "role" not in c for c in opened)

    def test_same_mesh_instances_use_their_local_shape_and_refuse_the_wrong_target(self):
        scene = twins_scene()
        identity = self.publish(scene)
        binding = live.bound_scene(identity["binding_id"])
        assert len(scene.parts) == 1
        with patch.object(section_query, "compute_section_contours", wraps=section.compute_section_contours) as solve:
            for node in scene.nodes:
                key = node.occurrence_key
                reply = self.query(identity, occurrence_key=key, origin_mm=[0.5, 0, 0], normal=[1, 0, 0])
                assert solve.call_args.args[0].IsSame(binding.occurrence(key).shape)
                assert reply["area_valid"] and reply["material_area"] == pytest.approx(4)
                assert all(p[0] == pytest.approx(0.5) for p in reply["contours"][0]["samples_3d"])
            solve.reset_mock()
            self.refused(dict(identity, occurrence_key="gone"), "target_missing", 422)
            ambiguous = replace(binding, ambiguous=frozenset({identity["occurrence_key"]}))
            with patch.object(live, "bound_scene", return_value=ambiguous):
                self.refused(identity, "target_ambiguous", 422)
            with patch.object(live, "bound_scene", return_value=replace(binding, binding_id="another")):
                self.refused(identity, "stale_model")
            with patch.object(live, "bound_scene", return_value=replace(binding, problems=("incomplete",))):
                self.refused(identity, "not_ready")
            wrong = binding.occurrence(scene.nodes[1].occurrence_key)
            with patch.object(preview.SceneBinding, "occurrence", return_value=wrong):
                self.refused(identity, "binding_mismatch", 422)
            solve.assert_not_called()

    def test_same_mesh_republished_requires_a_new_confirmed_binding(self):
        scene = tube_scene()
        old = self.publish(scene)
        self.kernel.binds = False
        fresh = self.publish(scene)
        assert old["binding_id"] != fresh["binding_id"]
        self.refused(old, "stale_model")
        self.refused(fresh, "not_ready")
        self.state._settle_binding(live.bound_scene(fresh["binding_id"]).summary())
        assert_counts(self.query(fresh, samples_per_edge=32), "ready", 2, 2)
        self.refused(old, "stale_model")
        for field, value in (("server_instance_id", "other"), ("activation_epoch", 0), ("kernel_epoch", 0)):
            foreign = {**fresh, field: value}
            self.refused(foreign, "stale_model")
            result = section_query.section_preview({**foreign, **PLANE, "request_id": 9})
            assert result["error_code"] == "stale_model"
        live.forget_bindings()
        self.refused(fresh, "stale_model")

    def test_invalid_fields_and_planes_are_rejected_before_enqueue(self):
        request = {**self.publish(tube_scene()), **PLANE, "request_id": 7}
        before = self.kernel.bridge.execution_log
        assert self.client.post(ROUTE, content=b"{").json()["error_code"] == "invalid_request"
        assert self.client.post(ROUTE, json=[]).status_code == 400
        for params in (
            {"request_id": True}, {"plane_revision": 1.0}, {"activation_epoch": -1}, {"kernel_epoch": 2**53},
            {"samples_per_edge": 4.0}, {"samples_per_edge": 3}, {"max_chord_error_mm": 0},
            {"entities": []}, {"node_id": 1}, {"section_session_id": ""}, {"section_session_id": "\ud800"},
            {"normal": [0, 0, 0]}, {"normal": [0, 1e-13, 0]}, {"origin_mm": [0, 0, float("nan")]},
            {"normal": [0, 0, "1"]}, {"origin_mm": [0, 0]}, {"normal": [0, 0, 1e300]},
        ):
            payload = json.dumps({**request, **params}).encode()
            response = self.client.post(ROUTE, content=payload, headers={"Content-Type": "application/json"})
            assert response.status_code == 400, response.text
            error = response.json()
            assert is_inspection_payload("section_reply", error)
            assert error["error_code"] == ("invalid_plane" if params.keys() & PLANE.keys() else "invalid_request")
            assert error["binding_id"] == request["binding_id"] and error["occurrence_key"] == request["occurrence_key"]
            assert not params.keys() & error.keys()
        assert before == self.kernel.bridge.execution_log

    def test_real_contact_precision_and_sampling_budget(self):
        sphere = scad.make_part_rpart("sphere", scad.make_sphere_rsolid(20))
        sphere_id = self.publish(preview.compile_preview(sphere))
        assert_counts(self.query(sphere_id, 422, origin_mm=[0, 0, 20]), "contact_only", 0, 1)
        identity = self.publish(tube_scene())
        assert_counts(self.query(identity, 422, max_chord_error_mm=1e-8), "budget_exceeded", 2, 2)
        tilted = self.query(identity, 422, normal=[0.1, 0, 1], max_chord_error_mm=1e-12)
        assert_counts(tilted, "precision_unmet", 2, 2)

    def test_controlled_sampling_and_solver_failures_preserve_classification(self):
        identity = self.publish(tube_scene())
        sampler = section._sample_section_edge
        dropped = ([], "Circle", 0.0)
        with patch.object(section, "_sample_section_edge", return_value=dropped):
            assert_counts(self.query(identity, 422), "filtered_empty", 2, 2)
        with patch.object(section, "_sample_section_edge", wraps=sampler, side_effect=[DEFAULT, dropped]):
            assert_counts(self.query(identity, 422), "incomplete", 2, 2)
        with patch.object(section, "_run_raw_section", side_effect=RuntimeError("boom")):
            assert_counts(self.query(identity, 500), "solve_failed", None, None)
        assert_counts(self.query(identity), "ready", 2, 2)

    def test_invalid_counts_missing_contours_and_wrong_revision_are_transport_errors(self):
        identity = self.publish(tube_scene())
        valid = self.query(identity, origin_mm=[0, 0, -5])
        for edits in (
            {"raw_vertex_count": 1}, {"raw_edge_count": 2}, {"raw_edge_count": None},
            {"raw_edge_count": "0"}, {"raw_edge_count": 0.0}, {"raw_edge_count": False},
            {"section_status": "ready", "raw_edge_count": 2, "raw_vertex_count": 2},
            {"plane_revision": 4}, {"occurrence_key": "different"},
        ):
            bad = {**valid, "request_id": self.number + 1, **edits}
            with patch.object(section_query, "section_preview", return_value=bad):
                self.refused(identity, "transport_error", 502)
        del valid["raw_vertex_count"]
        with patch.object(section_query, "section_preview", return_value=dict(valid, request_id=self.number + 1)):
            self.refused(identity, "transport_error", 502)

    def test_kernel_response_outlives_stdout_limit_and_temp_files_are_released(self):
        identity = self.publish(tube_scene())
        message = "x" * 1_100_000
        error = dict(identity, request_id=1, ok=False, error_code="internal_error", message=message)
        with patch.object(tempfile, "tempdir", str(self.workspace)):
            with patch.object(section_query, "section_preview", return_value=error):
                assert self.query(identity, 500)["message"] == message
            with patch.object(self.kernel.bridge, "_execute", return_value={"success": False, "log": "unavailable"}):
                self.refused(identity, "transport_error", 502)
            with patch.object(tempfile, "mkstemp", side_effect=OSError("unavailable")):
                self.refused(identity, "transport_error", 502)
            assert not list(self.workspace.glob("sca-section-*.json"))
        assert_counts(self.query(identity), "ready", 2, 2)
