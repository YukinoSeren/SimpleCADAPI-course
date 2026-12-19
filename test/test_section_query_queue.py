"""Formal contour and measurement requests over TCP through the same editor queue.

QueryQueueCase serves the real editor app and runs the kernel snippets in process. Its
SCA_QUEUE_EVIDENCE option records the per-ticket timeline, including real socket closes.
"""

from __future__ import annotations

import tempfile
from collections.abc import Iterator
from concurrent.futures import Future
from contextlib import contextmanager
from pathlib import Path
from threading import Event
from unittest.mock import patch

import pytest

from test_editor_measure import operand, readings
from test_editor_query_queue import WAIT, QueryQueueCase, RawRequest

from simplecadapi.editor.inspection_contracts import inspection_reply_matches, is_inspection_payload
from simplecadapi.editor.section_query import section_preview
from simplecadapi.editor.server import CLIENT_SESSION_HEADER

CONTOURS = "/api/section/contours"


class SectionQueueTest(QueryQueueCase):
    def setUp(self) -> None:
        super().setUp()
        self.kernel.section_query = self.bridge.section_query
        self.kernel.measure_query = self.bridge.measure_query

    @contextmanager
    def busy_kernel(self) -> Iterator[None]:
        release = self.recalc()
        try:
            yield
        finally:
            release.set()

    def cut(self, name: str, number: int, *, page: str = "page-1", session: str = "cut-1", x: float = 0.5) -> RawRequest:
        # The right-hand 2 mm cube is displaced by 5 mm in X. The plane is local to that cube.
        body = self.identity(number) | {
            "occurrence_key": "occ/twins/right",
            "section_session_id": session,
            "plane_revision": number,
            "origin_mm": [x, 0, 0],
            "normal": [1, 0, 0],
        }
        return self.send(name, body, {CLIENT_SESSION_HEADER: page}, path=CONTOURS)

    def held_cut(self) -> tuple[RawRequest, Path]:
        """Track this ticket's private response file without observing any other tests' files."""
        with patch.object(tempfile, "tempdir", str(self.workspace)):
            pending = self.cut("A", 1)
        (output,) = self.workspace.glob("sca-section-*.json")
        return pending, output

    def distance(self) -> RawRequest:
        entities = [operand(node, "vertex_0") for node in self.kernel.scene.nodes[:2]]
        body = self.identity(50) | {"entities": entities}
        return self.send("M", body, {CLIENT_SESSION_HEADER: "page-1"}, path="/api/measure")

    def check_distance(self, pending: RawRequest) -> None:
        status, reply = pending.answer()
        assert status == 200, reply
        assert is_inspection_payload("measure_reply", reply)
        assert inspection_reply_matches(pending.body, pending.body, reply)
        distance = readings(reply)["vertex_distance"]
        assert (distance["value"], distance["unit"]) == (5, "mm")

    def check_cut(self, pending: RawRequest, error: str | None = None) -> None:
        status, reply = pending.answer()
        assert status == (409 if error else 200), reply
        assert is_inspection_payload("section_reply", reply)
        assert inspection_reply_matches(pending.body, pending.body, reply)
        assert all(reply[key] == pending.body[key] for key in pending.body.keys() - {"origin_mm", "normal"})
        if error:
            assert reply["error_code"] == error and not reply["ok"]
            assert "contours" not in reply
            return
        assert reply["section_status"] == "ready" and reply["raw_edge_count"] == 4
        assert reply["material_area"] == pytest.approx(4)
        (square,) = reply["contours"]
        assert square["closed"]
        assert all(point[0] == pytest.approx(pending.body["origin_mm"][0]) for point in square["samples_3d"])

    def test_pending_cut_is_replaced_in_place_ahead_of_measurement(self) -> None:
        with self.busy_kernel():
            a, output = self.held_cut()
            m = self.distance()
            b = self.cut("B", 2, x=0.25)
            self.check_cut(a, "superseded")
            assert not output.exists()
        self.check_cut(b)
        self.check_distance(m)
        queued = self.wait_event("B", "queued").detail
        assert (queued["position"], queued["replaced"]) == (0, self.ticket("A"))
        assert self.received() == ["R", "B", "M"]

    def test_removed_cut_leaves_no_place_for_replacement(self) -> None:
        with self.busy_kernel():
            a, output = self.held_cut()
            m = self.distance()
            a.disconnect()
            assert self.wait_event("A", "outer-gone").detail["effect"] == "removed"
            assert not output.exists()
            b = self.cut("B", 2)
        self.check_distance(m)
        self.check_cut(b)
        assert self.wait_event("B", "queued").detail["replaced"] is None
        assert self.received() == ["R", "M", "B"]

    def test_other_pages_and_other_section_sessions_keep_their_own_tickets(self) -> None:
        with self.busy_kernel():
            a = self.cut("A", 1)
            page = self.cut("P", 2, page="page-2")
            session = self.cut("S", 3, session="cut-2")
            b = self.cut("B", 4)
        self.check_cut(a, "superseded")
        for pending in (b, page, session):
            self.check_cut(pending)
        assert self.received() == ["R", "B", "P", "S"]

    def test_old_binding_is_refused_before_send_and_new_binding_queues_normally(self) -> None:
        with self.busy_kernel():
            a = self.cut("A", 1)
            self.settle()
            m = self.distance()
            b = self.cut("B", 2)
        assert a.body["binding_id"] != b.body["binding_id"]
        self.check_cut(a, "stale_model")
        self.check_distance(m)
        self.check_cut(b)
        assert self.wait_event("B", "queued").detail["replaced"] is None
        assert self.received() == ["R", "M", "B"]

    def test_bad_plane_and_late_older_request_cannot_retire_a_valid_pending_cut(self) -> None:
        with self.busy_kernel():
            b = self.cut("B", 2)
            malformed = dict(b.body, request_id=3)
            del malformed["normal"]
            invalid = self.send("invalid", malformed, {CLIENT_SESSION_HEADER: "page-1"}, path=CONTOURS, queued=False)
            status, reply = invalid.answer()
            assert (status, reply["error_code"]) == (400, "invalid_request")
            assert self.ticket_of(3) is None
            self.check_cut(self.cut("A", 1), "superseded")
        self.check_cut(b)
        assert self.steps("A") == ["refused-older", "reply"]
        assert self.received() == ["R", "B"]

    def test_newer_request_retires_sent_cut_even_at_the_same_plane(self) -> None:
        entered, release = self.holds.hold(lambda *_: True)
        try:
            a = self.cut("A", 1)
            assert entered.wait(WAIT)
            b = self.cut("B", 2)
        finally:
            release.set()
        self.check_cut(a, "superseded")
        self.check_cut(b)
        assert self.received() == ["A", "B"]

    def rebind_before_reply(self, expected: str) -> None:
        # Rebind after the solver has finished but before the route can use its answer.
        ready: Future[dict] = Future()
        release = Event()

        def delayed(request: dict) -> dict:
            result = section_preview(request)
            ready.set_result(result)
            assert release.wait(WAIT)
            return result

        with patch("simplecadapi.editor.section_query.section_preview", delayed):
            try:
                a = self.cut("A", 1)
                assert ready.result(timeout=WAIT)["section_status"] == expected
                self.settle()
            finally:
                release.set()
            self.check_cut(a, "stale_model")

    def test_rebinding_discards_even_a_completed_native_contour(self) -> None:
        self.rebind_before_reply("ready")
        self.check_cut(self.cut("B", 2))
        assert self.received() == ["A", "B"]

    def test_rebinding_discards_a_completed_solver_failure(self) -> None:
        with patch("simplecadapi.editor.section._run_raw_section", side_effect=RuntimeError("solver unavailable")):
            self.rebind_before_reply("solve_failed")
        self.check_cut(self.cut("B", 2))
        assert self.received() == ["A", "B"]

    def test_disconnect_after_send_finishes_cut_before_the_following_measurement(self) -> None:
        entered, release = self.holds.hold(lambda *_: True)
        try:
            a, output = self.held_cut()
            assert entered.wait(WAIT)
            a.disconnect()
            assert self.wait_event("A", "outer-gone").detail["effect"] == "sent"
            assert output.exists()  # The worker still owns the file until the inner call ends.
            m = self.distance()
        finally:
            release.set()
        self.check_distance(m)
        assert not output.exists()
        end = self.wait_event("A", "inner-end")
        assert end.detail["outcome"] == "ok"
        assert end.seq < self.wait_event("M", "inner-start").seq
        assert "reply" not in self.steps("A")
        assert self.received() == ["A", "M"]
