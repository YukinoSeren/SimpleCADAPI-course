"""The shared query queue over real HTTP: disconnects, in-place replacement, and answers that went stale.

The editor app is served by a real uvicorn server, and every request below is a raw socket, so a page that goes away is
a real TCP close the server notices.  The kernel's queue, its send authorization and the query snippets are the real
ones; only the inner call to marimo runs in this process (:class:`kernel_queue_support.InProcessKernel`), where a test
holds it to fix the order.  ``R`` is a notebook recalculation that keeps the kernel busy, ``A``/``B`` are requests of
one section session (``B`` newer), ``M`` is a measurement.  Every test checks the queue's own log: the order the server
made each step effective, and which ticket's inner call the kernel received.

Set ``SCA_QUEUE_EVIDENCE=<dir>`` to write each test's timeline there (the evidence posted on the PR).
"""

from __future__ import annotations

import json
import os
import socket
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Callable

import pytest

pytest.importorskip("uvicorn")
import uvicorn

from kernel_queue_support import InProcessKernel
from test_editor_publish_state import Page, ServerCase, pair_scene
from test_instance_binding import node, twins_scene

from simplecadapi.editor.kernel import QueueEvent
from simplecadapi.editor.server import CLIENT_SESSION_HEADER, create_app
from simplecadapi.runtime import live

WAIT = 10.0


def wait_until(predicate: Callable[[], Any], what: str, timeout: float = WAIT) -> Any:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.005)
    raise AssertionError(f"timed out waiting for {what}")


class LiveServer:
    """The editor app on a real port (no lifespan: no kernel boot, no endpoint file)."""

    def __init__(self, app: Any) -> None:
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            self.port = probe.getsockname()[1]
        self.server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=self.port, log_level="error", lifespan="off"))
        self.thread = threading.Thread(target=self.server.run, name="uvicorn", daemon=True)

    def start(self) -> None:
        self.thread.start()
        wait_until(lambda: self.server.started, "uvicorn to start")

    def stop(self) -> None:
        self.server.should_exit = True
        self.thread.join(WAIT)


class RawRequest:
    """One HTTP request on its own connection: the page can read the answer or go away (close the socket)."""

    def __init__(self, port: int, path: str, body: dict, headers: dict[str, str] | None = None) -> None:
        payload = json.dumps(body).encode()
        lines = [f"POST {path} HTTP/1.1", "Host: 127.0.0.1", "Content-Type: application/json", f"Content-Length: {len(payload)}", "Connection: close"]
        lines += [f"{name}: {value}" for name, value in (headers or {}).items()]
        self.sock = socket.create_connection(("127.0.0.1", port))
        self.sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode() + payload)
        self.body = body

    def answer(self, timeout: float = WAIT) -> tuple[int, Any]:
        self.sock.settimeout(timeout)
        data = b""
        while chunk := self.sock.recv(65536):
            data += chunk
        self.sock.close()
        head, _, content = data.partition(b"\r\n\r\n")
        status = int(head.split(b" ", 2)[1])
        try:
            return status, json.loads(content)
        except ValueError:
            return status, content

    def disconnect(self) -> None:
        self.sock.close()


class Holds:
    """The kernel's inner calls a test holds: each rule holds the first call it matches until released."""

    def __init__(self) -> None:
        self.rules: list[tuple[Callable[[str, str], bool], threading.Event, threading.Event]] = []
        self.lock = threading.Lock()

    def hold(self, predicate: Callable[[str, str], bool]) -> tuple[threading.Event, threading.Event]:
        entered, release = threading.Event(), threading.Event()
        with self.lock:
            self.rules.append((predicate, entered, release))
        return entered, release

    def release_all(self) -> None:
        with self.lock:
            for _, _, release in self.rules:
                release.set()

    def __call__(self, label: str, code: str) -> None:
        with self.lock:
            rule = next((rule for rule in self.rules if not rule[1].is_set() and rule[0](label, code)), None)
            if rule is not None:
                rule[1].set()
        if rule is not None:
            assert rule[2].wait(WAIT), f"the held call {label} was never released"


class QueryQueueCase(ServerCase):
    def setUp(self) -> None:
        super().setUp()
        live.forget_bindings()
        self.addCleanup(live.forget_bindings)
        self.kernel.binds = True
        self.kernel.scene = twins_scene()
        self.cube_a = node(self.kernel.scene, "occ/twins/left").definition_binding_key
        self.holds = Holds()
        self.addCleanup(self.holds.release_all)
        self.renew_kernel_queue()
        self.server = LiveServer(create_app(self.state))
        self.server.start()
        self.addCleanup(self.server.stop)
        self.open()
        self.settle()
        self.assertTrue(self.state.publish.current.queryable)
        self.names: dict[int, str] = {}
        self.requests: list[RawRequest] = []
        self.addCleanup(lambda: [request.disconnect() for request in self.requests])

    def renew_kernel_queue(self) -> None:
        """A new kernel's queue (after another notebook was opened, the old one is stopped)."""
        self.bridge = InProcessKernel(Path(tempfile.gettempdir()))
        self.bridge.gate = self.holds
        self.kernel.bridge = self.bridge
        self.addCleanup(self.bridge.stop)

    def tearDown(self) -> None:
        directory = os.environ.get("SCA_QUEUE_EVIDENCE")
        if directory:
            Path(directory).mkdir(parents=True, exist_ok=True)
            (Path(directory) / f"{self.id().rsplit('.', 1)[-1]}.txt").write_text(self.timeline(), encoding="utf-8")
        super().tearDown()

    # -- requests ------------------------------------------------------------------------------------------

    def identity(self, request_id: int, state: dict | None = None) -> dict:
        state = state or self.state.publish.current.to_wire()
        return {name: state[name] for name in ("server_instance_id", "activation_epoch", "kernel_epoch", "binding_id")} | {"request_id": request_id}

    def send(self, name: str, body: dict, headers: dict[str, str] | None = None, path: str = "/api/binding/resolve", *, queued: bool = True) -> RawRequest:
        request = RawRequest(self.server.port, path, body, headers)
        self.requests.append(request)
        if queued and "request_id" in body:
            ticket = wait_until(lambda: self.ticket_of(body["request_id"]), f"{name} to reach the queue")
            self.names[ticket] = name
        return request

    def section(self, name: str, request_id: int, *, session: str = "section-1", page: str | None = "page-1", state: dict | None = None, plane: int = 1) -> RawRequest:
        body = self.identity(request_id, state) | {"occurrence_key": "occ/twins/right", "section_session_id": session, "plane_revision": plane}
        return self.send(name, body, {CLIENT_SESSION_HEADER: page} if page else None)

    def measure(self, name: str, request_id: int, state: dict | None = None, *, queued: bool = True) -> RawRequest:
        operands = [
            {"occurrence_key": key, "definition_binding_key": self.cube_a, "kind": "vertex", "topology_token": "vertex_0"}
            for key in ("occ/twins/left", "occ/twins/right")
        ]
        return self.send(name, self.identity(request_id, state) | {"entities": operands}, {CLIENT_SESSION_HEADER: "page-1"}, queued=queued)

    def recalc(self) -> threading.Event:
        """``R``: a notebook recalculation the kernel is held in; set the returned event to let it finish."""
        entered, release = self.holds.hold(lambda label, code: "recalc" in code)
        thread = threading.Thread(target=self.bridge.execute, args=("print('recalc')",), daemon=True)
        thread.start()
        assert entered.wait(WAIT)
        self.names[self.events("claimed")[-1].ticket] = "R"
        return release

    # -- the queue's log -------------------------------------------------------------------------------------

    def log(self) -> list[QueueEvent]:
        return self.bridge.execution_log

    def events(self, *kinds: str, ticket: int | None = None) -> list[QueueEvent]:
        return [e for e in self.log() if (not kinds or e.event in kinds) and (ticket is None or e.ticket == ticket)]

    def ticket_of(self, request_id: int) -> int | None:
        return next((e.ticket for e in self.events("queued", "refused-older") if e.detail.get("request_id") == request_id), None)

    def ticket(self, name: str) -> int:
        return next(ticket for ticket, known in self.names.items() if known == name)

    def steps(self, name: str) -> list[str]:
        """What happened to *name*'s ticket, in order (a cancel with its effect)."""
        return [f"{e.event}:{e.detail['effect']}" if e.event == "cancel" else e.event for e in self.events(ticket=self.ticket(name))]

    def received(self) -> list[str]:
        """Whose inner call the kernel received, in order."""
        return [self.names.get(e.ticket, f"q{e.ticket}") for e in self.events("inner-start")]

    def wait_event(self, name: str, event: str) -> QueueEvent:
        return wait_until(lambda: next(iter(self.events(event, ticket=self.ticket(name))), None), f"{event} of {name}")

    def timeline(self) -> str:
        rows = []
        for e in self.log():
            who = self.names.get(e.ticket, f"q{e.ticket}")
            inner = f" inner#{e.inner}" if e.inner is not None else ""
            detail = " ".join(f"{k}={v}" for k, v in e.detail.items() if v is not None)
            rows.append(f"#{e.seq:<3} {who:<3} q{e.ticket:<3} {e.event:<14}{inner} {detail}".rstrip())
        return "\n".join(rows) + "\n"


class DisconnectTest(QueryQueueCase):
    """P0 1: the outer request ends; a kernel call already sent still ends, and the next measurement completes."""

    def test_a_sent_query_whose_page_goes_away_runs_to_its_end_and_the_measurement_after_it_completes(self) -> None:
        entered, release = self.holds.hold(lambda label, code: label == "binding.resolve")
        a = self.section("A", 1)
        self.assertTrue(entered.wait(WAIT))  # A's inner call is in the kernel
        a.disconnect()
        gone = self.wait_event("A", "outer-gone")
        self.assertEqual(gone.detail["effect"], "sent")
        m = self.measure("M", 50)
        release.set()
        status, reply = m.answer()
        self.assertEqual(status, 200, reply)
        self.assertEqual(([e["node_id"] for e in reply["entities"]], reply["request_id"]), (["node/twins/left", "node/twins/right"], 50))
        self.assertEqual(self.steps("A"), ["queued", "claimed", "sent", "inner-start", "cancel:sent", "outer-gone", "inner-end"])
        self.assertEqual(self.events("inner-end", ticket=self.ticket("A"))[0].detail["outcome"], "ok")  # it ended normally
        self.assertEqual(self.steps("M"), ["queued", "claimed", "sent", "inner-start", "inner-end", "reply"])
        self.assertEqual(self.received(), ["A", "M"])

    def test_a_waiting_query_whose_page_goes_away_leaves_the_queue_unsent(self) -> None:
        release = self.recalc()
        a = self.section("A", 1)
        m = self.measure("M", 50)
        a.disconnect()
        self.assertEqual(self.wait_event("A", "outer-gone").detail["effect"], "removed")
        release.set()
        status, reply = m.answer()
        self.assertEqual(status, 200, reply)
        self.assertEqual(self.steps("A"), ["queued", "cancel:removed", "outer-gone"])
        self.assertEqual(self.received(), ["R", "M"])  # A never reached the kernel

    def test_a_level_of_detail_request_whose_page_goes_away_is_not_sent_and_leaves_no_file(self) -> None:
        with tempfile.TemporaryDirectory() as files:
            saved, tempfile.tempdir = tempfile.tempdir, files  # (where the query's file is made)
            try:
                release = self.recalc()
                lod = self.send("LOD", {"keys": ["part"], "linear": 0.03, "angular": 0.05}, path="/api/preview/refine")
                ticket = wait_until(
                    lambda: next((e.ticket for e in self.events("queued") if e.detail.get("route") == "/api/preview/refine"), None), "the LOD request"
                )
                self.names[ticket] = "LOD"
                self.assertEqual(len(list(Path(files).glob("sca-lod-*"))), 1)
                lod.disconnect()
                self.assertEqual(self.wait_event("LOD", "outer-gone").detail["effect"], "removed")
                self.assertEqual(list(Path(files).glob("sca-lod-*")), [])  # removed with the ticket
                release.set()
                wait_until(lambda: self.events("inner-end"), "R to end")
            finally:
                tempfile.tempdir = saved
        self.assertEqual(self.steps("LOD"), ["queued", "cancel:removed", "outer-gone"])
        self.assertEqual(self.received(), ["R"])


class ReplacementTest(QueryQueueCase):
    """P0 2: within one page, binding and section session a newer request takes a waiting one's place, ahead of M."""

    def test_b_accepted_before_a_goes_away_takes_its_place_ahead_of_the_measurement(self) -> None:
        release = self.recalc()
        a = self.section("A", 1)
        m = self.measure("M", 50)
        b = self.section("B", 2, plane=2)
        status, reply = a.answer()  # A's page is still there: it is told
        self.assertEqual((status, reply["error_code"], reply["request_id"]), (409, "superseded", 1))
        a.disconnect()  # a late disconnect of A changes nothing for B
        release.set()
        self.assertEqual(b.answer()[0], 200)
        self.assertEqual(m.answer()[0], 200)
        queued_b = self.events("queued", ticket=self.ticket("B"))[0]
        self.assertEqual((queued_b.detail["position"], queued_b.detail["replaced"]), (0, self.ticket("A")))
        self.assertEqual(self.steps("A"), ["queued", "superseded", "reply"])
        self.assertEqual(self.received(), ["R", "B", "M"])

    def test_a_removed_before_b_arrives_puts_b_after_the_measurement(self) -> None:
        release = self.recalc()
        a = self.section("A", 1)
        m = self.measure("M", 50)
        a.disconnect()
        self.wait_event("A", "outer-gone")
        b = self.section("B", 2, plane=2)
        release.set()
        self.assertEqual(m.answer()[0], 200)
        self.assertEqual(b.answer()[0], 200)
        queued_b = self.events("queued", ticket=self.ticket("B"))[0]
        self.assertEqual((queued_b.detail["position"], queued_b.detail["replaced"]), (1, None))
        self.assertEqual(self.received(), ["R", "M", "B"])

    def test_another_page_another_section_session_or_no_page_id_is_never_replaced(self) -> None:
        release = self.recalc()
        a = self.section("A", 1)
        others = [
            self.section("P2", 2, page="page-2"),  # the same section session id on another page
            self.section("S2", 3, session="section-2"),  # another section session of the same page
            self.section("NP", 4, page=None),  # a page that names itself not: never replaced, never replaces
        ]
        b = self.section("B", 5, plane=2)
        release.set()
        self.assertEqual(a.answer()[1]["error_code"], "superseded")
        self.assertEqual([request.answer()[0] for request in (*others, b)], [200, 200, 200, 200])
        self.assertEqual(self.received(), ["R", "B", "P2", "S2", "NP"])

    def test_an_invalid_section_target_neither_takes_a_waiting_requests_place_nor_moves_its_session(self) -> None:
        release = self.recalc()
        a = self.section("A", 1)
        m = self.measure("M", 50)
        section = self.identity(0) | {"section_session_id": "section-1", "plane_revision": 2}
        operands = [{"occurrence_key": "occ/twins/left", "definition_binding_key": self.cube_a, "kind": "vertex", "topology_token": "vertex_0"}]
        invalid = {
            "no target": section | {"request_id": 2, "occurrence_key": None},
            "mixed": section | {"request_id": 3, "occurrence_key": "occ/twins/right", "entities": operands},
            "bad plane": section | {"request_id": 4, "occurrence_key": "occ/twins/right", "plane_revision": -1},
        }
        for name, body in invalid.items():
            status, reply = self.send(name, body, {CLIENT_SESSION_HEADER: "page-1"}, queued=False).answer()
            self.assertEqual((status, reply["error_code"], reply["request_id"]), (400, "invalid_request", body["request_id"]), name)
        self.assertEqual([e.event for e in self.events("queued", "superseded", "refused-older")], ["queued", "queued", "queued"])  # R, A, M only
        release.set()
        self.assertEqual((a.answer()[0], m.answer()[0]), (200, 200))
        self.assertEqual(self.received(), ["R", "A", "M"])
        # the session's latest request is still A's: request 2 is accepted as newer
        self.assertEqual(self.section("B", 2, plane=2).answer()[0], 200)

    def test_an_older_request_that_arrives_after_a_newer_one_is_superseded_without_queueing(self) -> None:
        release = self.recalc()
        b = self.section("B", 2, plane=2)
        a = self.section("A", 1)
        status, reply = a.answer()
        self.assertEqual((status, reply["error_code"]), (409, "superseded"))
        release.set()
        self.assertEqual(b.answer()[0], 200)
        self.assertEqual(self.steps("A"), ["refused-older", "reply"])
        self.assertEqual(self.received(), ["R", "B"])

    def test_a_running_request_answered_after_a_newer_one_was_accepted_is_superseded(self) -> None:
        entered, release = self.holds.hold(lambda label, code: label == "binding.resolve")
        a = self.section("A", 1)
        self.assertTrue(entered.wait(WAIT))
        b = self.section("B", 2, plane=2)  # A is in the kernel: B queues behind it
        release.set()
        self.assertEqual(a.answer()[1]["error_code"], "superseded")
        self.assertEqual(b.answer()[0], 200)
        self.assertEqual(self.received(), ["A", "B"])


class StaleAnswerTest(QueryQueueCase):
    """P0 3: after a rebind, another notebook or a page that left, an older answer cannot become the current one."""

    def test_a_query_of_the_binding_before_a_rebind_is_refused_at_its_turn_and_the_new_ones_run_in_order(self) -> None:
        release = self.recalc()
        old = self.state.publish.current.to_wire()
        a = self.section("A", 1, state=old)
        self.settle()  # the model was published again: a new binding
        new = self.state.publish.current.to_wire()
        self.assertNotEqual(new["binding_id"], old["binding_id"])
        m = self.measure("M", 50, state=new)
        b = self.section("B", 2, state=new, plane=2)  # the same page and section session, under the new binding
        release.set()
        status, reply = a.answer()
        self.assertEqual((status, reply["error_code"], reply["binding_id"]), (409, "stale_model", old["binding_id"]))
        self.assertEqual((m.answer()[0], b.answer()[0]), (200, 200))
        self.assertEqual(self.steps("A"), ["queued", "claimed", "refused", "reply"])
        self.assertEqual(self.received(), ["R", "M", "B"])

    def test_an_answer_that_comes_after_a_rebind_is_stale(self) -> None:
        entered, release = self.holds.hold(lambda label, code: label == "binding.resolve")
        m = self.measure("M", 50)
        self.assertTrue(entered.wait(WAIT))
        self.settle()
        release.set()
        status, reply = m.answer()
        self.assertEqual((status, reply["error_code"]), (409, "stale_model"))
        self.assertEqual(self.received(), ["M"])  # it ran, its answer is not the current one

    def test_opening_another_notebook_refuses_what_waits_and_the_new_kernel_answers(self) -> None:
        release = self.recalc()
        a = self.section("A", 1)
        m = self.measure("M", 50)
        old, old_bridge = self.state.publish.current.to_wire(), self.bridge
        self.open("other.py")  # the old kernel is stopped: its queue rejects what waits
        for request in (a, m):
            status, reply = request.answer()
            self.assertEqual((status, reply["error_code"]), (409, "stale_model"))
        release.set()
        self.assertEqual([e.event for e in old_bridge.execution_log if e.event in ("stopped",)], ["stopped", "stopped"])
        self.renew_kernel_queue()
        self.settle()
        status, reply = self.measure("M2", 51).answer()
        self.assertEqual(status, 200, reply)
        status, reply = self.measure("M-old", 52, state=old, queued=False).answer()  # a page that still holds the old notebook's state
        self.assertEqual((status, reply["error_code"]), (409, "stale_model"))

    def test_entity_details_looked_up_while_the_model_changed_do_not_overwrite_the_pick(self) -> None:
        entity = "entity-1"  # (what the kernel says of it does not matter here: whether it is said as current does)
        with self.page() as socket:
            page = Page(socket)
            self.state.dispatch_command({"type": "entity.info", "entity_id": entity, "node_id": "node/twins/left"})
            current, _ = page.next_of("entity.info")
            self.assertNotIn("stale", current)
            entered, release = self.holds.hold(lambda label, code: label == "entity.info")
            self.state.dispatch_command({"type": "entity.info", "entity_id": entity, "node_id": "node/twins/left"})
            self.assertTrue(entered.wait(WAIT))
            self.kernel.scene = pair_scene()  # another model is published while the kernel looks
            self.settle()
            release.set()
            late, _ = page.next_of("entity.info")
        self.assertEqual((late["entity_id"], late["entity"], late["stale"]), (entity, None, True))


class SendAuthorizationTest(QueryQueueCase):
    """P1 (follow-up evidence, here already): a disconnect pinned between the claim and the send authorization, and
    between the authorization and the inner call."""

    def hold_at(self, stage: str) -> tuple[threading.Event, threading.Event]:
        entered, release = threading.Event(), threading.Event()

        def checkpoint(at: str, ticket: Any) -> None:
            if at == stage and ticket.label == "binding.resolve" and not entered.is_set():
                entered.set()
                assert release.wait(WAIT)

        self.bridge._executions.checkpoint = checkpoint
        return entered, release

    def test_a_disconnect_registered_before_the_send_authorization_keeps_the_call_from_the_kernel(self) -> None:
        entered, release = self.hold_at("claimed")
        a = self.section("A", 1)
        self.assertTrue(entered.wait(WAIT))
        a.disconnect()
        self.assertEqual(self.wait_event("A", "outer-gone").detail["effect"], "before-send")
        m = self.measure("M", 50)
        release.set()
        self.assertEqual(m.answer()[0], 200)
        self.assertEqual(self.steps("A"), ["queued", "claimed", "cancel:before-send", "outer-gone", "refused"])
        self.assertEqual(self.received(), ["M"])  # A's inner call count is 0

    def test_a_disconnect_after_the_send_authorization_still_sends_once_and_ends(self) -> None:
        entered, release = self.hold_at("sent")
        a = self.section("A", 1)
        self.assertTrue(entered.wait(WAIT))
        a.disconnect()
        self.assertEqual(self.wait_event("A", "outer-gone").detail["effect"], "sent")
        m = self.measure("M", 50)
        release.set()
        self.assertEqual(m.answer()[0], 200)
        self.assertEqual(self.steps("A"), ["queued", "claimed", "sent", "cancel:sent", "outer-gone", "inner-start", "inner-end"])
        self.assertEqual(self.received(), ["A", "M"])  # A's inner call count is 1, and it ended
