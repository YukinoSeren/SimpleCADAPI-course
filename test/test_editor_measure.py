"""M-02: HTTP measurements on published native scenes through the shared kernel queue."""

from __future__ import annotations

import asyncio
import json
import math
from concurrent.futures import Future
from threading import Event
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

pytest.importorskip("starlette")

from test_editor_publish_state import ServerCase
from test_editor_query_queue import QueryQueueCase
from test_instance_binding import twins_scene

import simplecadapi as scad
from simplecadapi.editor.inspection_contracts import (
    inspection_reply_matches,
    is_inspection_payload,
)
from simplecadapi.editor.measure import measure_preview, query_measurements
from simplecadapi.editor.publish_state import PlanState
from simplecadapi.editor.server import CLIENT_SESSION_HEADER
from simplecadapi.runtime import live
from simplecadapi.scene import measure, preview


def ring_scene(diameter):
    stock = scad.make_cylinder_rsolid(10, 8)
    bore = scad.make_cylinder_rsolid(diameter / 2, 10, bottom_face_center=(0, 0, -1))
    return preview.compile_preview(scad.make_part_rpart("ring", scad.cut_rsolid(stock, bore)))


def operand(node, token):
    return {
        "occurrence_key": node.occurrence_key,
        "definition_binding_key": node.definition_binding_key,
        "kind": token.split("_")[0],
        "topology_token": token,
    }


def request_for(state, *entities, request_id=7):
    return {
        "server_instance_id": state.server_instance_id,
        "activation_epoch": state.activation_epoch,
        "kernel_epoch": state.kernel_epoch,
        "binding_id": state.binding_id,
        "request_id": request_id,
        "entities": list(entities),
    }


def readings(reply):
    assert reply["ok"], reply
    result = {item["id"]: item for item in reply["measurements"]}
    assert len(result) == len(reply["measurements"])
    return result


def assert_diameter(reply, expected):
    items = readings(reply)
    assert items["edge_length"]["value"] == pytest.approx(math.pi * expected)
    assert items["circle_radius"]["value"] == pytest.approx(expected / 2)
    diameter = items["circle_diameter"]
    assert diameter["status"] == "ready" and diameter["unit"] == "mm"
    assert diameter["value"] == pytest.approx(expected, abs=0.01)
    assert {anchor["occurrence_key"] for anchor in diameter["anchors"]} == {"part/ring"}
    first, second, center = [anchor["assembled_cad_point_mm"] for anchor in diameter["anchors"]]
    assert center == pytest.approx([0, 0, 8])
    assert math.dist(first, second) == pytest.approx(expected)
    assert math.dist(first, center) == pytest.approx(expected / 2)
    assert math.dist(second, center) == pytest.approx(expected / 2)


class MeasureTest(ServerCase):
    def setUp(self):
        super().setUp()
        self.addCleanup(live.forget_bindings)
        self.kernel.binds = True
        self.kernel.measure_query = self.kernel.bridge.measure_query
        self.open()

    def publish(self, scene):
        self.kernel.scene = scene
        self.settle()
        return self.state.publish.current

    def query(self, request, status=200):
        response = self.client.post("/api/measure", json=request)
        assert response.status_code == status, response.text
        reply = response.json()
        assert is_inspection_payload("measure_reply", reply)
        assert inspection_reply_matches(request, request, reply)
        assert all(reply[key] == value for key, value in request.items())
        return reply

    def refused(self, request, code, status=409):
        reply = self.query(request, status=status)
        assert not reply["ok"] and reply["error_code"] == code, reply
        assert "measurements" not in reply
        return reply

    def test_change_bore_with_failed_upload_and_pending_confirmation(self):
        first = ring_scene(10)
        old = request_for(self.publish(first), operand(first.nodes[0], "edge_3"))
        assert_diameter(self.query(old), 10)
        second = ring_scene(8)
        self.kernel.raise_on_publish = TimeoutError("upload result unknown")
        with pytest.raises(TimeoutError):
            self.publish(second)
        assert self.state.publish.current.publish_status == "unknown"
        assert self.state.latest_preview_bytes is not None
        self.refused(old, "stale_model")

        self.kernel.raise_on_publish = None
        self.kernel.binds = False
        pending = self.publish(second)
        new = request_for(pending, operand(second.nodes[0], "edge_3"), request_id=8)
        self.refused(new, "not_ready")
        self.state._settle_binding(live.bound_scene(pending.binding_id).summary())
        assert_diameter(self.query(new), 8)
        self.refused(old, "stale_model")
        self.refused({**new, "entities": old["entities"]}, "invalid_selection", 400)

    def test_instances_sharing_a_mesh_keep_original_placement_and_operand_order(self):
        scene = twins_scene()
        current = self.publish(scene)
        left, right, other = [operand(node, "vertex_0") for node in scene.nodes]
        assert len(scene.parts) == 1
        for first, second, delta in ((left, right, (5, 0, 0)), (right, left, (-5, 0, 0)), (left, other, (0, 7, 0))):
            result = readings(self.query(request_for(current, first, second)))["vertex_distance"]
            assert result["unit"] == "mm"
            assert result["value"] == pytest.approx(math.hypot(*delta))
            a, b = result["anchors"]
            assert [a["occurrence_key"], b["occurrence_key"]] == [first["occurrence_key"], second["occurrence_key"]]
            assert [y - x for x, y in zip(a["assembled_cad_point_mm"], b["assembled_cad_point_mm"])] == pytest.approx(
                delta
            )
        wrong = dict(left, occurrence_key=other["occurrence_key"])
        mismatch = self.refused(request_for(current, left, wrong), "invalid_selection", 400)
        assert "binding_mismatch" in mismatch["message"]
        self.refused(request_for(current, left, dict(right, kind="edge")), "invalid_selection", 400)
        self.refused(request_for(current, left, dict(right, topology_token="vertex_999")), "target_missing", 422)
        self.refused(request_for(current, left, dict(right, occurrence_key="gone")), "target_missing", 422)
        self.refused(request_for(current, left, left), "invalid_selection", 400)
        self.refused(request_for(current, left), "invalid_selection", 400)

    def test_revoke_resend_and_late_confirmation_then_restart_the_same_notebook(self):
        scene = ring_scene(10)
        first = self.publish(scene)
        edge = operand(scene.nodes[0], "edge_3")
        old = request_for(first, edge)
        assert self.state.revoke_binding(first.binding_id, "resolver lost the scene")
        self.refused(old, "stale_model")
        attempt = f"{first.activation_epoch}.{first.kernel_epoch}.{first.model_publish_id}"
        self.kernel.binds = False
        assert self.kernel.publish_preview(f"{self.state.preview_url}?publish={attempt}")["ok"]
        resent = self.state.publish.current
        assert resent.model_publish_id == first.model_publish_id and resent.binding_id != first.binding_id
        new = request_for(resent, edge)
        self.state._settle_binding(live.bound_scene(first.binding_id).summary())
        self.refused(old, "stale_model")
        self.refused(new, "not_ready")
        self.state._settle_binding(live.bound_scene(resent.binding_id).summary())
        assert_diameter(self.query(new), 10)

        self.adopt()
        self.refused(new, "stale_model")
        self.kernel.binds = True
        restarted = self.publish(scene)
        assert restarted.model_publish_id == first.model_publish_id
        assert restarted.kernel_epoch != resent.kernel_epoch
        self.refused(new, "stale_model")
        fresh = request_for(restarted, edge)
        assert_diameter(self.query(fresh), 10)
        for key, value in (("server_instance_id", "other"), ("activation_epoch", 0), ("kernel_epoch", 0)):
            foreign = {**fresh, key: value}
            self.refused(foreign, "stale_model")
            assert measure_preview(foreign)["error_code"] == "stale_model"
        live.forget_bindings()
        self.refused(fresh, "stale_model")

    def test_display_change_keeps_binding_but_same_mesh_republish_invalidates_it(self):
        scene = ring_scene(8)
        first = self.publish(scene)
        edge = operand(scene.nodes[0], "edge_3")
        old = request_for(first, edge)
        changed = self.state.publish.set_plan(first.binding_id, PlanState("ready", "v2", {"steps": []}))
        assert changed.transport_seq > first.transport_seq and changed.binding_id == first.binding_id
        assert_diameter(self.query(old), 8)
        self.state.part_store = type(self.state.part_store)()  # Force delta rejection and full resend.
        second = self.publish(scene)
        assert len(self.kernel.posted_urls) == 3
        assert self.kernel.posted_urls[-1] == self.kernel.posted_urls[-2]
        assert second.binding_id != first.binding_id
        self.refused(old, "stale_model")
        assert_diameter(self.query(request_for(second, edge)), 8)

    def test_bad_json_and_mixed_section_input_are_refused_before_enqueue(self):
        scene = ring_scene(8)
        current = request_for(self.publish(scene), operand(scene.nodes[0], "edge_3"))
        before = self.kernel.bridge.execution_log
        for payload in (b"{", json.dumps(dict(current, section_session_id="mixed")).encode()):
            response = self.client.post("/api/measure", content=payload, headers={"Content-Type": "application/json"})
            assert response.status_code == 400
            assert response.json()["error_code"] == "invalid_request"
            assert is_inspection_payload("measure_reply", response.json())
        assert self.kernel.bridge.execution_log == before

    def test_failed_scratch_execution_is_a_transport_error(self):
        scene = ring_scene(8)
        request = request_for(self.publish(scene), operand(scene.nodes[0], "edge_3"))
        with patch.object(self.kernel.bridge, "_execute", return_value={"success": False, "log": "unavailable"}):
            self.refused(request, "transport_error", 502)
        assert_diameter(self.query(request), 8)

    def test_partial_publish_and_no_product_never_reuse_the_previous_reading(self):
        scene = ring_scene(10)
        old = request_for(self.publish(scene), operand(scene.nodes[0], "edge_3"))
        attempt = self.state.publish.begin()
        response = self.client.post(
            f"/api/runtime/preview?publish={attempt.token}",
            content=preview.encode_preview(ring_scene(8)),
            headers={"X-Preview-Partial": json.dumps({"failed": [{"cell": "c1"}]})},
        )
        assert response.status_code == 200 and self.state.publish.current.publish_status == "partial"
        self.refused(old, "stale_model")
        assert self.publish(None).publish_status == "no_product"
        self.refused(old, "stale_model")
        assert_diameter(self.query(request_for(self.publish(scene), operand(scene.nodes[0], "edge_3"))), 10)

    def test_all_applicable_readings_and_independent_solver_failure(self):
        scene = ring_scene(10)
        state = self.publish(scene)

        def pair(token_a, token_b):
            return request_for(state, operand(scene.nodes[0], token_a), operand(scene.nodes[0], token_b))

        circles = readings(self.query(pair("edge_3", "edge_4")))
        assert circles["circle_center_distance"]["value"] == pytest.approx(8)
        assert circles["minimum_distance"]["value"] == pytest.approx(8)
        planes = readings(self.query(pair("face_1", "face_2")))
        assert planes["parallel_plane_distance"]["value"] == pytest.approx(8)
        assert planes["plane_angle"]["unit"] == "deg" and planes["plane_angle"]["value"] == 0
        with patch.object(measure, "_distance", side_effect=RuntimeError("no closest points")):
            lines = readings(self.query(pair("edge_1", "edge_5")))
        assert lines["line_angle"]["value"] == 0 and lines["line_angle"]["unit"] == "deg"
        assert lines["minimum_distance"] == {
            "id": "minimum_distance",
            "status": "solve_failed",
            "message": "no closest points",
            "retryable": True,
        }

    def test_loose_surface_is_not_a_solid_selection(self):
        scene = twins_scene()
        preview.add_surfaces(scene, {"sheet": scad.make_box_rsolid(1, 1, 1)._iter_faces()[0]})
        state = self.publish(scene)
        request = request_for(state, operand(scene.nodes[0], "face_0"), operand(scene.nodes[-1], "face_0"))
        self.refused(request, "invalid_selection", 400)

    def test_kernel_exception_and_nonfinite_output_do_not_escape_as_readings(self):
        scene = ring_scene(10)
        request = request_for(self.publish(scene), operand(scene.nodes[0], "edge_3"))
        with patch("simplecadapi.editor.measure.measure_entities", side_effect=RuntimeError("unavailable")):
            self.refused(request, "internal_error", 500)
        anchor = measure.MeasurementAnchor("center", "part/ring", (0, 0, 8))
        invalid = measure.Measurement("circle_radius", "mm", math.nan, (anchor,))
        with patch("simplecadapi.editor.measure.measure_entities", return_value=(invalid,)):
            self.refused(request, "internal_error", 500)


class MeasurementQueueTest(QueryQueueCase):
    """Real TCP requests. Only the inner marimo transport runs in this process."""

    def setUp(self):
        super().setUp()
        self.kernel.measure_query = self.bridge.measure_query

    def submit(self, number, *entities):
        body = self.identity(number) | {"entities": list(entities)}
        return self.send(f"M{number}", body, {CLIENT_SESSION_HEADER: "page-1"}, path="/api/measure")

    def twins(self, number):
        left, right = self.kernel.scene.nodes[:2]
        return self.submit(number, operand(left, "vertex_0"), operand(right, "vertex_0"))

    def answer(self, request, expected=200):
        status, reply = request.answer()
        assert status == expected, reply
        assert is_inspection_payload("measure_reply", reply)
        assert all(reply[key] == value for key, value in request.body.items())
        if expected != 200:
            assert reply["error_code"] == "stale_model" and "measurements" not in reply
        return reply

    def test_pending_measurement_is_refused_before_send_on_rebind(self):
        release = self.recalc()
        try:
            old = self.twins(50)
            self.settle()
        finally:
            release.set()
        self.answer(old, 409)
        result = readings(self.answer(self.twins(51)))["vertex_distance"]
        assert (result["value"], result["unit"]) == (5, "mm")
        assert self.received() == ["R", "M51"]

    def rebind_before_reply(self, token):
        self.kernel.scene = ring_scene(10)
        self.settle()
        edge = operand(self.kernel.scene.nodes[0], token)
        # Hold the real native result until the server confirms the next binding.
        ready, release = Future(), Event()

        def delayed(request):
            answer = measure_preview(request)
            ready.set_result(answer)
            assert release.wait(10)
            return answer

        with patch("simplecadapi.editor.measure.measure_preview", delayed):
            try:
                old = self.submit(60, edge)
                original = ready.result(timeout=10)
                self.kernel.scene = ring_scene(8)
                self.settle()
            finally:
                release.set()
            self.answer(old, 409)
        current = self.submit(61, operand(self.kernel.scene.nodes[0], "edge_3"))
        assert_diameter(self.answer(current), 8)
        return original

    def test_rebind_retires_a_completed_reading(self):
        assert_diameter(self.rebind_before_reply("edge_3"), 10)

    def test_rebind_retires_a_completed_selection_error(self):
        assert self.rebind_before_reply("edge_999")["error_code"] == "target_missing"

    def test_section_replacement_leaves_measurements_in_fifo_order(self):
        release = self.recalc()
        try:
            a = self.section("A", 1)
            first = self.twins(50)
            b = self.section("B", 2)
            second = self.twins(51)
        finally:
            release.set()
        assert a.answer()[1]["error_code"] == "superseded"
        assert b.answer()[0] == 200
        for pending in (first, second):
            assert readings(self.answer(pending))["vertex_distance"]["value"] == 5
        assert self.received() == ["R", "B", "M50", "M51"]

    def test_section_disconnect_allows_following_measurement(self):
        entered, release = self.holds.hold(lambda label, code: label == "binding.resolve")
        try:
            a = self.section("A", 1)
            assert entered.wait(10)
            a.disconnect()
            assert self.wait_event("A", "outer-gone").detail["effect"] == "sent"
            pending = self.twins(50)
        finally:
            release.set()
        result = readings(self.answer(pending))["vertex_distance"]
        assert (result["value"], result["unit"]) == (5, "mm")
        assert self.received() == ["A", "M50"]

    def test_disconnected_measurement_leaves_the_queue_without_execution(self):
        release = self.recalc()
        try:
            self.twins(50).disconnect()
            assert self.wait_event("M50", "outer-gone").detail["effect"] == "removed"
            pending = self.twins(51)
        finally:
            release.set()
        self.answer(pending)
        assert self.received() == ["R", "M51"]


@pytest.fixture
def issued():
    return {
        "server_instance_id": "server",
        "activation_epoch": 1,
        "kernel_epoch": 2,
        "binding_id": "binding",
        "request_id": 2**53 - 1,
        "entities": [
            {"occurrence_key": key, "definition_binding_key": "cube", "kind": "vertex", "topology_token": "vertex_0"}
            for key in ("left", "right")
        ],
    }


@pytest.mark.parametrize(
    "changes",
    [
        {"server_instance_id": ""},
        {"binding_id": None},
        {"activation_epoch": True},
        {"kernel_epoch": -1},
        {"request_id": 2**53},
        {"request_id": 1.0},
        {"entities": []},
        {"entities": [{}]},
        {"section_session_id": "mixed"},
        {"display_matrix": [1, 0, 0]},
        {"requestId": 1},
    ],
)
def test_malformed_requests_never_enter_the_queue(issued, changes):
    submit = AsyncMock()
    body = {**issued, **changes}
    status, error = asyncio.run(query_measurements(body, submit))
    submit.assert_not_awaited()
    assert status == 400 and error["error_code"] == "invalid_request"
    assert is_inspection_payload("measure_reply", error)
    assert not changes.keys() & error.keys()
    assert all(error[k] == v for k, v in issued.items() if k not in changes)


def test_missing_and_invalid_operands_have_no_partial_list_echo(issued):
    first, second = issued["entities"]
    for entities in (
        [first, second, first],
        [first, dict(second, kind="solid")],
        [first, dict(second, topology_token="")],
        [first, dict(second, extra="field")],
        [first, {k: v for k, v in second.items() if k != "occurrence_key"}],
    ):
        error = measure_preview(dict(issued, entities=entities))
        assert error["error_code"] == "invalid_request"
        assert "entities" in error["message"]
        assert error["request_id"] == issued["request_id"] and "entities" not in error
        assert is_inspection_payload("measure_reply", error)

    for body in (None, [], "text", {k: v for k, v in issued.items() if k != "request_id"}):
        submit = AsyncMock()
        status, error = asyncio.run(query_measurements(body, submit))
        submit.assert_not_awaited()
        assert status == 400 and error["error_code"] == "invalid_request" and "request_id" not in error
        assert is_inspection_payload("measure_reply", error)


def test_corrupt_or_unrelated_kernel_replies_are_not_relabelled(issued):
    reading = {
        "id": "vertex_distance",
        "status": "ready",
        "value": 5,
        "unit": "mm",
        "anchors": [
            {"occurrence_key": key, "assembled_cad_point_mm": [x, 0, 0]} for key, x in (("left", 0), ("right", 5))
        ],
    }
    success = {**issued, "ok": True, "measurements": [reading]}
    wrong_anchor = dict(reading["anchors"][0], occurrence_key="not-selected")
    failure = {**issued, "ok": False, "error_code": "invalid_selection", "message": "old"}
    for answer in (
        None,
        {},
        dict(success, measurements=[]),
        dict(success, measurements=[dict(reading, anchors=[wrong_anchor])]),
        dict(success, request_id=0),
        dict(failure, binding_id="retired"),
        dict(success, entities=issued["entities"][::-1]),
        dict(failure, entities=issued["entities"][::-1]),
    ):
        submit = AsyncMock(return_value=SimpleNamespace(gone=False, error_code=None, answer=answer))
        status, error = asyncio.run(query_measurements(issued, submit))
        assert status == 502 and error["error_code"] == "transport_error"
        assert is_inspection_payload("measure_reply", error)
        assert error["entities"] == issued["entities"] and "measurements" not in error


def test_queue_disconnect_and_transport_failure(issued):
    disconnected = AsyncMock(return_value=SimpleNamespace(gone=True))
    assert asyncio.run(query_measurements(issued, disconnected)) == (499, None)
    unavailable = SimpleNamespace(gone=False, status=502, error_code="transport_error", message="no response")
    status, error = asyncio.run(query_measurements(issued, AsyncMock(return_value=unavailable)))
    assert status == 502 and error == {**issued, "ok": False, "error_code": "transport_error", "message": "no response"}
