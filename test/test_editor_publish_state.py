"""E-02a: the v2 publish state travels with every frame of the model, and stale publishes change nothing.

The server is driven through its real routes: the kernel side is the real ``simplecadapi.runtime.live.publish_preview``
(its POST routed into the app), pages are real WebSocket connections of the Starlette test client.  Only the marimo
kernel process is replaced (by :class:`FakeKernel`, which runs the kernel-side publish in this process).
"""

from __future__ import annotations

import asyncio
import io
import json
import os
import tempfile
import unittest
import urllib.error
import urllib.parse
from pathlib import Path
from typing import Any

import pytest

pytest.importorskip("starlette")

from starlette.testclient import TestClient

import simplecadapi as scad
from simplecadapi.editor.preview_parts import parse_preview
from simplecadapi.editor.publish_state import Attempt, PlanState, PublishState
from simplecadapi.editor.server import WorkspaceState, create_app
from simplecadapi.runtime import live
from simplecadapi.scene import preview as P
from kernel_queue_support import InProcessKernel

PAIR_NOTEBOOK = '''# /// script
# requires-python = ">=3.10"
# dependencies = ["simplecadapi"]
#
# [tool.simplecadapi]
# id = "pair"
# revision = "1.0.0"
# ///
import marimo

app = marimo.App()


with app.setup:
    import simplecadapi as scad


@app.cell
def _():
    _cube = scad.make_part_rpart("cube", scad.make_box_rsolid(2, 2, 2))
    _pair = scad.make_assembly_rassembly("pair")
    _pair = scad.add_component_rassembly(_pair, _cube, "base", scad.identity_placement_rplacement())
    pair = scad.add_component_rassembly(_pair, _cube, "lid", scad.make_placement_rplacement((3, 0, 0)))
    return (pair,)


if __name__ == "__main__":
    app.run()
'''

PLAN = {
    "format": "simplecadapi.explode",
    "version": 1,
    "assemblyId": "pair",
    "steps": [{"id": "move-lid", "label": "move the lid", "moves": [{"path": ["lid"], "translationMm": [20, 0, 0]}]}],
}


def pair_scene(gap: float = 3.0) -> P.PreviewScene:
    cube = scad.make_part_rpart("cube", scad.make_box_rsolid(2, 2, 2))
    pair = scad.make_assembly_rassembly("pair")
    pair = scad.add_component_rassembly(pair, cube, "base", scad.identity_placement_rplacement())
    pair = scad.add_component_rassembly(pair, cube, "lid", scad.make_placement_rplacement((gap, 0, 0)))
    return P.compile_preview(pair)


def with_root(data: bytes, root: dict) -> bytes:
    """*data* with a ``root`` field added to its header (what a v2 kernel writes; the store must keep it)."""
    size = int.from_bytes(data[len(P.MAGIC) : len(P.MAGIC) + 4], "little")
    start = len(P.MAGIC) + 8
    header = json.loads(data[start : start + size])
    header["root"] = root
    encoded = json.dumps(header, separators=(",", ":")).encode()
    encoded += b" " * (-len(encoded) % 8)
    return P.MAGIC + len(encoded).to_bytes(4, "little") + b"\0\0\0\0" + encoded + data[start + size :]


def header_of(data: bytes) -> dict:
    size = int.from_bytes(data[len(P.MAGIC) : len(P.MAGIC) + 4], "little")
    start = len(P.MAGIC) + 8
    return json.loads(data[start : start + size])


def decode_frame(frame: bytes) -> tuple[dict, bytes]:
    size = int.from_bytes(frame[:4], "big")
    return json.loads(frame[4 : 4 + size]), frame[4 + size :]


class FakeKernel:
    """The part of a marimo kernel the server's settle uses; the publish runs the real kernel-side code."""

    def __init__(self, client: TestClient) -> None:
        self.client = client
        self.setup_errors: list[str] = []
        self.scene: P.PreviewScene | None = pair_scene()
        self.extra_root: dict | None = None
        self.raise_on_publish: BaseException | None = None
        self.posted_urls: list[str] = []
        # Whether the publish reports the binding the kernel made (E-02c), as the real kernel snippet does; off, the
        # binding of a publish stays pending (the E-02a tests drive confirmation by hand).
        self.binds = False
        self.alive = True
        self.marimo_url = "http://127.0.0.1:0"
        # The formal queries go through a real kernel queue whose transport runs the kernel snippets in this process.
        self.bridge = InProcessKernel(Path(tempfile.gettempdir()))
        self.binding_query = self.bridge.binding_query
        self.refine_query = self.bridge.refine_query

    def submit_query(self, *args: Any, **options: Any) -> Any:
        return self.bridge.submit_query(*args, **options)

    def entity_info(self, entity_id: str) -> Any:
        return self.bridge.entity_info(entity_id)

    def list_cells(self) -> list[dict]:
        return []

    def stop(self) -> None:
        self.alive = False
        self.bridge.stop()

    def _post(self, url: str, data: bytes, step: str, delta: bool, timeout: float) -> dict:
        self.posted_urls.append(url)
        if self.extra_root is not None:
            data = with_root(data, self.extra_root)
        parsed = urllib.parse.urlsplit(url)
        headers = {"Content-Type": "application/octet-stream", "X-Live-Step": step}
        reply = self.client.post(parsed.path + (f"?{parsed.query}" if parsed.query else ""), content=data, headers=headers)
        if reply.status_code >= 300:
            raise urllib.error.HTTPError(url, reply.status_code, reply.text, {}, io.BytesIO(reply.content))  # type: ignore[arg-type]
        return reply.json()

    def publish_preview(self, url: str, step: str = "") -> dict:
        if self.raise_on_publish is not None:
            raise self.raise_on_publish
        saved = (live._live_scene, live._post)
        scene = self.scene

        def no_product() -> P.PreviewScene:
            from simplecadapi.runtime.projection import ProductNotFoundError

            raise ProductNotFoundError("pair.py: no product yet")

        live._live_scene = (lambda: scene) if scene is not None else no_product  # type: ignore[assignment]
        live._post = self._post  # type: ignore[assignment]
        try:
            summary = live.publish_preview(url, step=step)
        except Exception as error:  # noqa: BLE001 (the kernel snippet catches all the same: SCA-PREVIEW-ERROR <type>: <line>)
            return {"ok": False, "error": f"{type(error).__name__}: {str(error).splitlines()[0] if str(error) else ''}"}
        finally:
            live._live_scene, live._post = saved  # type: ignore[assignment]
        out = {"ok": True, **{k: summary[k] for k in ("nodes", "parts", "bytes")}}
        if self.binds and "binding" in summary:
            out["binding"] = json.loads(json.dumps(summary["binding"]))  # (the snippet prints it as JSON)
        return out

    def resolve_binding(self, binding_id: str, request: dict) -> dict:
        """What the real kernel snippet answers (``describe_resolution`` in the kernel, its reply as JSON)."""
        return self.bridge.resolve_binding(binding_id, request)


class Page:
    """A connected page: every frame it is sent, decoded."""

    def __init__(self, socket: Any) -> None:
        self.socket = socket

    def next(self) -> tuple[dict, bytes | None]:
        message = self.socket.receive()
        if message.get("bytes") is not None:
            return decode_frame(message["bytes"])
        return json.loads(message["text"]), None

    def next_of(self, *types: str) -> tuple[dict, bytes | None]:
        for _ in range(200):
            envelope, data = self.next()
            if envelope.get("type") in types:
                return envelope, data
        raise AssertionError(f"no {types} frame")


class ServerCase(unittest.TestCase):
    def setUp(self) -> None:
        live._posted = set()
        self.addCleanup(lambda: setattr(live, "_posted", set()))
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.workspace = Path(tmp.name).resolve()
        (self.workspace / "pair.py").write_text(PAIR_NOTEBOOK, encoding="utf-8")
        (self.workspace / "other.py").write_text(PAIR_NOTEBOOK.replace('id = "pair"', 'id = "other"'), encoding="utf-8")
        self.state = WorkspaceState(self.workspace, self.workspace / "pair.py")
        self.state.port = 1
        # Filing the model on disk runs on a thread of its own after each publish; it is not what these tests check and
        # must not write into the workspace while it is being removed.
        self.state.after_publish = lambda *args, **kwargs: None  # type: ignore[method-assign]
        self.client = TestClient(create_app(self.state))
        self.client.__enter__()
        self.addCleanup(self.client.__exit__, None, None, None)
        self.state.hub.attach_loop(self.client.portal.call(asyncio.get_running_loop))  # type: ignore[union-attr]
        self.kernel = FakeKernel(self.client)
        self.addCleanup(lambda: self.kernel.bridge.stop())

    # -- driving the server the way its kernel lifecycle does ---------------------------------------

    def open(self, name: str = "pair.py") -> None:
        """Open a notebook (a new activation) and adopt a kernel for it, as ``start_kernel`` does."""
        state = self.state
        target = self.workspace / name
        generation = state.reserve_switch()
        self.assertTrue(state._begin_switch(target, generation))
        self.adopt()
        # ``start_kernel`` freezes the source manifest and saved params before the kernel runs its cells; the fake
        # kernel lifecycle skips that, so capture it here for the revision transport.
        state.capture_run_inputs()

    def adopt(self) -> None:
        state = self.state
        with state.publish.lock:
            state.kernel = self.kernel  # type: ignore[assignment]
            state.emit_state(state.publish.adopt_kernel(has_model=state.latest_preview_bytes is not None))

    def settle(self) -> None:
        self.state.settle()

    def write_plan(self, document: Any, name: str = "pair.explode.json") -> None:
        path = self.workspace / name
        temporary = path.with_suffix(".tmp")
        temporary.write_text(document if isinstance(document, str) else json.dumps(document), encoding="utf-8")
        temporary.replace(path)  # an atomic replace, as an author's editor does

    def page(self):
        return self.client.websocket_connect("/ws")


class PublishStateTest(unittest.TestCase):
    def test_every_new_state_has_a_newer_transport_seq_and_a_reopen_is_a_new_activation(self) -> None:
        publish = PublishState("srv", "ws")
        a = publish.activate("a.py")
        b = publish.activate("b.py")
        again = publish.activate("a.py")
        self.assertEqual([s.activation_epoch for s in (a, b, again)], [1, 2, 3])
        self.assertLess(a.transport_seq, b.transport_seq)
        self.assertLess(b.transport_seq, again.transport_seq)
        self.assertEqual(again.notebook_key, "a.py")

    def test_a_complete_accepted_attempt_is_bound_and_a_resend_keeps_its_binding(self) -> None:
        publish = PublishState("srv", "ws")
        publish.activate("a.py")
        publish.adopt_kernel(has_model=False)
        attempt = publish.begin()
        assert attempt is not None
        first = publish.accept(attempt, partial=False, plan=PlanState("absent"))
        self.assertEqual((first.binding_status, first.bound, first.queryable), ("pending", True, False))
        ready = publish.confirm_binding(first.binding_id)
        assert ready is not None
        self.assertTrue(ready.queryable)
        again = publish.accept(attempt, partial=False, plan=PlanState("absent"))
        self.assertEqual((again.binding_id, again.binding_status), (first.binding_id, "ready"))  # the resend keeps both
        self.assertEqual(first.model_publish_id, again.model_publish_id)
        self.assertGreater(again.transport_seq, first.transport_seq)
        newer = publish.begin()
        assert newer is not None
        self.assertFalse(publish.is_current(attempt))
        second = publish.accept(newer, partial=False, plan=PlanState("absent"))
        self.assertNotEqual(second.binding_id, first.binding_id)  # a new publish is a new binding, same mesh or not

    def test_a_binding_is_queryable_only_once_that_same_binding_is_confirmed(self) -> None:
        publish = PublishState("srv", "ws")
        publish.activate("a.py")
        publish.adopt_kernel(has_model=False)
        first = publish.accept(publish.begin(), partial=False, plan=PlanState("absent"))
        self.assertFalse(first.queryable)  # complete and shown, but nobody confirmed it can be queried
        self.assertIsNone(publish.confirm_binding("other-srv:1.1.1"))  # another server instance's binding
        self.assertIsNone(publish.confirm_binding("srv:1.1.2"))  # an attempt that is not the current one
        second = publish.accept(publish.begin(), partial=False, plan=PlanState("absent"))
        self.assertIsNone(publish.confirm_binding(first.binding_id))  # a confirmation of the older binding, late
        self.assertEqual(publish.current, second)
        ready = publish.confirm_binding(second.binding_id)
        assert ready is not None
        self.assertEqual((ready.binding_status, ready.queryable, ready.binding_id), ("ready", True, second.binding_id))
        self.assertGreater(ready.transport_seq, second.transport_seq)
        self.assertIsNone(publish.confirm_binding(second.binding_id))  # confirmed already: no new state
        revoked = publish.revoke_binding(second.binding_id, "the instance resolver refused it")
        assert revoked is not None
        self.assertEqual((revoked.binding_status, revoked.binding_id, revoked.queryable), ("display_only", None, False))
        self.assertIsNone(publish.confirm_binding(second.binding_id))  # revoked: a late confirmation changes nothing
        third = publish.accept(publish.begin(), partial=False, plan=PlanState("absent"))
        publish.kernel_lost("restarting")
        publish.adopt_kernel(has_model=True)
        self.assertIsNone(publish.confirm_binding(third.binding_id))  # the kernel that made it is gone

    def test_an_ordinary_rebuild_keeps_the_binding_until_its_outcome(self) -> None:
        publish = PublishState("srv", "ws")
        publish.activate("a.py")
        publish.adopt_kernel(has_model=False)
        attempt = publish.begin()
        bound = publish.accept(attempt, partial=False, plan=PlanState("absent"))
        later = publish.begin()
        self.assertEqual(publish.current, bound)  # still queryable while the kernel rebuilds
        failed = publish.finish(later, "failed", "boom")
        assert failed is not None
        self.assertFalse(failed.queryable)
        self.assertEqual((failed.publish_status, failed.binding_status, failed.binding_id), ("failed", "display_only", None))
        self.assertEqual(failed.plan_status, "waiting")

    def test_the_servers_record_decides_and_an_older_attempt_reporting_late_changes_nothing(self) -> None:
        publish = PublishState("srv", "ws")
        publish.activate("a.py")
        publish.adopt_kernel(has_model=False)
        attempt = publish.begin()
        bound = publish.accept(attempt, partial=False, plan=PlanState("absent"))
        self.assertIsNone(publish.finish(attempt, "unknown", "the receipt was lost"))  # it was taken: still bound
        self.assertEqual(publish.current, bound)
        newer = publish.begin()
        self.assertIsNone(publish.finish(attempt, "failed", "late"))  # not the latest attempt
        self.assertIsNotNone(publish.finish(newer, "unknown", "no answer"))
        self.assertEqual(publish.current.publish_status, "unknown")

    def test_a_partial_model_or_a_model_nobody_asked_for_is_display_only(self) -> None:
        publish = PublishState("srv", "ws")
        publish.activate("a.py")
        publish.adopt_kernel(has_model=False)
        partial = publish.accept(publish.begin(), partial=True, plan=PlanState("ready", "r"))
        self.assertEqual((partial.publish_status, partial.binding_status, partial.plan_status), ("partial", "display_only", "waiting"))
        external = publish.accept(None, partial=False, plan=PlanState("ready", "r"))
        self.assertEqual((external.model_source, external.binding_status), ("external", "display_only"))

    def test_a_new_kernel_drops_the_binding_and_old_attempts(self) -> None:
        publish = PublishState("srv", "ws")
        publish.activate("a.py")
        publish.adopt_kernel(has_model=False)
        attempt = publish.begin()
        publish.accept(attempt, partial=False, plan=PlanState("absent"))
        lost = publish.kernel_lost("restarting")
        self.assertEqual((lost.binding_status, lost.model_source), ("none", "none"))
        self.assertFalse(publish.is_current(attempt))
        adopted = publish.adopt_kernel(has_model=True)
        self.assertEqual((adopted.kernel_epoch, adopted.activation_epoch), (2, 1))
        self.assertFalse(publish.is_current(attempt))

    def test_a_plan_change_applies_only_to_the_binding_it_was_checked_against(self) -> None:
        publish = PublishState("srv", "ws")
        publish.activate("a.py")
        publish.adopt_kernel(has_model=False)
        bound = publish.accept(publish.begin(), partial=False, plan=PlanState("absent"))
        self.assertIsNone(publish.set_plan("another-binding", PlanState("ready", "r1")))
        changed = publish.set_plan(bound.binding_id, PlanState("ready", "r1", {"x": 1}))
        assert changed is not None
        self.assertEqual((changed.plan_status, changed.plan_revision, changed.binding_id), ("ready", "r1", bound.binding_id))
        self.assertIsNone(publish.set_plan(bound.binding_id, PlanState("ready", "r1", {"x": 1})))  # nothing new

    def test_tokens_round_trip_and_bad_ones_are_refused(self) -> None:
        self.assertEqual(Attempt.parse("3.2.7"), Attempt(3, 2, 7))
        for bad in ("", "1.2", "a.b.c", "0.1.1", "1.2.3.4", "-1.1.1"):
            self.assertIsNone(Attempt.parse(bad), bad)


class PublishOverRealRoutesTest(ServerCase):
    def test_initial_delta_resync_latest_and_disk_carry_the_same_state_and_header(self) -> None:
        self.kernel.extra_root = {"kind": "assembly", "id": "pair"}
        self.open()
        with self.page() as socket:
            page = Page(socket)
            hello, _ = page.next_of("hello")
            self.assertEqual((hello["protocol"], hello["server_instance_id"]), (2, self.state.instance))
            waiting, _ = page.next_of("preview.state")  # no model yet: the page still learns the session
            self.assertEqual(waiting["state"]["publish_status"], "waiting")
            self.settle()
            delta, data = page.next_of("preview")
            state = delta["state"]
            self.assertEqual(delta["transport"], "delta")
            self.assertEqual(
                (state["server_instance_id"], state["activation_epoch"], state["kernel_epoch"], state["model_publish_id"]),
                (self.state.instance, 1, 1, 1),
            )
            self.assertEqual((delta["state"]["publish_status"], delta["state"]["binding_status"]), ("complete", "pending"))
            self.assertEqual(delta["state"]["binding_id"], f"{self.state.instance}:1.1.1:1")  # attempt 1.1.1, the first binding
            # the confirmation (a test double here; E-02c's instance resolver in the editor) is one state frame
            self.assertTrue(self.state.confirm_binding(delta["state"]["binding_id"]))
            confirmed, nothing = page.next_of("preview.state")
            self.assertIsNone(nothing)
            state = confirmed["state"]
            self.assertEqual((state["binding_status"], state["binding_id"]), ("ready", delta["state"]["binding_id"]))
            self.assertGreater(state["transport_seq"], delta["state"]["transport_seq"])
            self.assertEqual(header_of(data)["root"], {"kind": "assembly", "id": "pair"})
            socket.send_json({"type": "preview.resync"})
            resync, whole = page.next_of("preview")
            self.assertEqual(resync["transport"], "resync")
            self.assertEqual(resync["state"], state)
            self.assertEqual(header_of(whole)["root"], {"kind": "assembly", "id": "pair"})
        with self.page() as socket:  # a page that joins late
            page = Page(socket)
            replay, whole = page.next_of("preview")
            self.assertEqual((replay["transport"], replay["state"]), ("replay", state))
            self.assertEqual(header_of(whole)["root"], {"kind": "assembly", "id": "pair"})
            self.assertEqual(set(parse_preview(whole).parts), set(self.kernel.scene.parts))
        latest = self.client.get("/api/preview/latest")
        self.assertEqual(header_of(latest.content)["root"], {"kind": "assembly", "id": "pair"})
        self.assertEqual(json.loads(latest.headers["X-Sca-Preview-State"])["binding_id"], state["binding_id"])
        self.assertEqual(self.client.get("/api/preview/state").json(), state)
        # the model kept on disk and restored by a later server keeps the header as well
        notebook = self.workspace / "pair.py"
        self.state.remember_model(notebook, "signature", self.state.latest_preview_bytes)
        later = WorkspaceState(self.workspace, notebook)
        later.set_preview(later._recall_model(notebook, "signature"))
        self.assertEqual(later._model.extra["root"], {"kind": "assembly", "id": "pair"})
        self.assertEqual(header_of(later.latest_preview_bytes)["root"], {"kind": "assembly", "id": "pair"})

    def test_a_delta_with_every_part_left_out_still_describes_the_model(self) -> None:
        self.kernel.extra_root = {"kind": "assembly", "id": "pair"}
        self.open()
        self.settle()
        self.settle()  # the kernel posts no part: the server holds them all
        self.assertEqual(parse_preview(b"" + self.state.latest_preview_bytes).extra["root"]["id"], "pair")
        self.assertEqual(self.kernel.posted_urls[-1].rsplit("=", 1)[-1], "1.1.2")

    def test_an_unchanged_model_still_moves_the_state_on(self) -> None:
        self.open()
        with self.page() as socket:
            page = Page(socket)
            self.settle()
            first, _ = page.next_of("preview")
            self.settle()  # the same model again
            again, data = page.next_of("preview")
        self.assertTrue(again["unchanged"])
        self.assertEqual(again["transport"], "delta")
        self.assertIsNone(data)  # nothing to reload, only the state
        self.assertGreater(again["state"]["transport_seq"], first["state"]["transport_seq"])
        self.assertNotEqual(again["state"]["binding_id"], first["state"]["binding_id"])
        self.assertEqual(again["state"]["model_publish_id"], 2)

    def test_a_resend_after_409_keeps_the_attempt(self) -> None:
        self.open()
        self.settle()
        self.state.part_store = type(self.state.part_store)()  # the server lost its parts (another model meanwhile)
        self.settle()
        urls = self.kernel.posted_urls
        self.assertEqual([url.rsplit("=", 1)[-1] for url in urls], ["1.1.1", "1.1.2", "1.1.2"])
        self.assertEqual(self.state.publish.current.model_publish_id, 2)
        self.assertEqual(self.state.publish.current.binding_status, "pending")
        self.assertTrue(self.state.publish.current.bound)

    def test_posts_of_an_older_attempt_kernel_or_activation_change_nothing(self) -> None:
        self.open()
        self.settle()
        bound = self.state.publish.current
        model = self.state._model
        data = P.encode_preview(pair_scene(gap=9.0))
        newer = self.state.publish.begin()  # a later settle asked for another attempt
        assert newer is not None
        self.assertEqual(self.client.post("/api/runtime/preview?publish=1.1.1", content=data).status_code, 410)
        self.assertEqual((self.state._model, self.state.publish.current), (model, bound))
        self.adopt()  # a new kernel
        self.assertEqual(self.client.post(f"/api/runtime/preview?publish={newer.token}", content=data).status_code, 410)
        self.open("other.py")  # a new activation
        reply = self.client.post("/api/runtime/preview?publish=1.2.1", content=data)
        self.assertEqual((reply.status_code, reply.json()["error_code"]), (410, "stale_model"))
        self.assertIsNone(self.state.latest_preview_bytes)
        self.assertEqual(self.client.post("/api/runtime/preview?publish=x", content=data).status_code, 400)

    def test_failures_revoke_the_binding_and_keep_the_picture(self) -> None:
        self.open()
        with self.page() as socket:
            page = Page(socket)
            self.settle()
            page.next_of("preview")
            for scene, error, expected in (
                (None, None, "no_product"),
                (pair_scene(), TimeoutError("the kernel did not answer"), "unknown"),
            ):
                self.kernel.scene, self.kernel.raise_on_publish = scene, error
                try:
                    self.settle()
                except TimeoutError:
                    pass
                failed, data = page.next_of("preview.state")
                self.assertIsNone(data)
                self.assertEqual(failed["state"]["publish_status"], expected)
                self.assertEqual((failed["state"]["binding_status"], failed["state"]["binding_id"]), ("display_only", None))
                self.assertIsNotNone(self.state.latest_preview_bytes)  # the last picture stays as a background
            self.kernel.raise_on_publish = None
            self.settle()
            recovered, _ = page.next_of("preview")
        self.assertEqual((recovered["state"]["publish_status"], recovered["state"]["binding_status"]), ("complete", "pending"))
        self.kernel.scene = None
        self.settle()
        with self.page() as socket:  # a page joining after a failure gets the picture with the current state
            replay, data = Page(socket).next_of("preview")
        self.assertIsNotNone(data)
        self.assertEqual((replay["transport"], replay["state"]["publish_status"]), ("replay", "no_product"))
        self.assertEqual(replay["state"]["binding_status"], "display_only")

    def test_only_a_confirmation_of_the_current_binding_makes_it_queryable(self) -> None:
        self.open()
        with self.page() as socket:
            page = Page(socket)
            self.settle()
            first, _ = page.next_of("preview")
            self.assertFalse(self.state.publish.current.queryable)
            self.settle()  # a new publish before the first was confirmed
            second, _ = page.next_of("preview")
            self.assertFalse(self.state.confirm_binding(first["state"]["binding_id"]))  # late: nothing is sent
            self.assertFalse(self.state.publish.current.queryable)
            self.assertTrue(self.state.confirm_binding(second["state"]["binding_id"]))
            confirmed, _ = page.next_of("preview.state")
        self.assertEqual((confirmed["state"]["binding_id"], confirmed["state"]["binding_status"]), (second["state"]["binding_id"], "ready"))
        self.assertTrue(self.state.publish.current.queryable)
        self.assertEqual(self.client.get("/api/preview/state").json(), confirmed["state"])

    def test_a_partial_model_is_shown_but_not_bound(self) -> None:
        self.open()
        live._last_partial = {"failed": [{"cell": "c1", "name": "_", "status": "error", "error": "x"}], "skipped": [], "shown": ["pair"]}
        self.addCleanup(lambda: setattr(live, "_last_partial", None))

        original = self.kernel._post

        def post_partial(url, data, step, delta, timeout):
            parsed = urllib.parse.urlsplit(url)
            reply = self.client.post(
                f"{parsed.path}?{parsed.query}", content=data, headers={"X-Preview-Partial": json.dumps(live._last_partial)}
            )
            if reply.status_code >= 300:
                raise urllib.error.HTTPError(url, reply.status_code, reply.text, {}, io.BytesIO(reply.content))  # type: ignore[arg-type]

        self.kernel._post = post_partial  # type: ignore[method-assign]
        self.settle()
        self.kernel._post = original  # type: ignore[method-assign]
        current = self.state.publish.current
        self.assertEqual((current.publish_status, current.binding_status, current.plan_status), ("partial", "display_only", "waiting"))

    def test_a_server_restart_is_a_new_instance(self) -> None:
        other = WorkspaceState(self.workspace, self.workspace / "pair.py")
        self.assertNotEqual(other.instance, self.state.instance)
        self.assertEqual(other.publish.current.server_instance_id, other.instance)
        self.assertEqual(other.publish.current.workspace_id, self.state.publish.current.workspace_id)

    def test_a_kernel_restart_keeps_the_activation_and_a_reopen_does_not(self) -> None:
        self.open()
        self.settle()
        generation = self.state.reserve_switch()
        self.assertTrue(self.state._begin_switch(self.workspace / "pair.py", generation, activate=False))
        self.assertEqual((self.state.publish.current.activation_epoch, self.state.publish.current.binding_status), (1, "none"))
        self.adopt()
        self.assertEqual((self.state.publish.current.activation_epoch, self.state.publish.current.kernel_epoch), (1, 2))
        self.open()  # the same notebook opened again
        self.assertEqual((self.state.publish.current.activation_epoch, self.state.publish.current.kernel_epoch), (2, 1))


class PlanPublishTest(ServerCase):
    def test_the_plan_rides_with_the_model_and_a_plan_edit_is_one_state_frame(self) -> None:
        self.write_plan(PLAN)
        self.open()
        with self.page() as socket:
            page = Page(socket)
            self.settle()
            published, _ = page.next_of("preview")
            state = published["state"]
            self.assertEqual(state["plan_status"], "ready")
            plan = state["plan"]
            self.assertEqual((plan["assemblyId"], plan["leaves"], plan["steps"][0]["offsetsMm"]), ("pair", [["lid"]], [[20.0, 0.0, 0.0]]))
            self.assertEqual(plan["planRevision"], state["plan_revision"])
            # the author edits the plan: only the plan changes
            edited = json.loads(json.dumps(PLAN))
            edited["steps"][0]["moves"][0]["translationMm"] = [0, 0, 15]
            self.write_plan(edited)
            os.utime(self.workspace / "pair.explode.json", ns=(1, 1))  # (a new mtime even on a coarse clock)
            self.state._watch_plan()
            changed, data = page.next_of("preview.state")
            self.assertIsNone(data)
            self.assertEqual(changed["state"]["binding_id"], state["binding_id"])
            self.assertEqual(changed["state"]["model_publish_id"], state["model_publish_id"])
            self.assertNotEqual(changed["state"]["plan_revision"], state["plan_revision"])
            self.assertEqual(changed["state"]["plan"]["steps"][0]["offsetsMm"], [[0.0, 0.0, 15.0]])
            # half written, then deleted: an explicit state each time, never half a plan
            (self.workspace / "pair.explode.json").write_text('{"format": "simplecadapi.explode", "vers', encoding="utf-8")
            self.state._watch_plan()
            broken, _ = page.next_of("preview.state")
            self.assertEqual((broken["state"]["plan_status"], broken["state"]["plan"]), ("invalid", None))
            self.assertIn("code", broken["state"]["plan_error"])
            (self.workspace / "pair.explode.json").unlink()
            self.state._watch_plan()
            gone, _ = page.next_of("preview.state")
            self.assertEqual((gone["state"]["plan_status"], gone["state"]["plan_revision"]), ("absent", None))

    def test_a_plan_that_does_not_fit_the_model_is_refused_whole_with_its_place(self) -> None:
        bad = json.loads(json.dumps(PLAN))
        bad["steps"][0]["moves"][0]["path"] = ["cover"]
        self.write_plan(bad)
        self.open()
        self.settle()
        current = self.state.publish.current
        self.assertEqual((current.plan_status, current.plan), ("invalid", None))
        self.assertEqual(current.plan_error["path"], ["cover"])
        self.assertEqual(current.plan_error["step_index"], 0)

    def test_the_offset_bound_comes_from_the_assembled_box(self) -> None:
        too_far = json.loads(json.dumps(PLAN))
        too_far["steps"][0]["moves"][0]["translationMm"] = [60, 0, 0]  # the pair's box is 5 x 2 x 2 mm: limit ~57.4 mm
        self.write_plan(too_far)
        self.open()
        self.settle()
        self.assertEqual(self.state.publish.current.plan_status, "invalid")
        within = json.loads(json.dumps(PLAN))
        within["steps"][0]["moves"][0]["translationMm"] = [57, 0, 0]
        self.write_plan(within)
        self.state._watch_plan()
        self.assertEqual(self.state.publish.current.plan_status, "ready")

    def test_a_plan_waits_while_there_is_no_bound_model(self) -> None:
        self.write_plan(PLAN)
        self.open()
        self.state._watch_plan()
        self.assertEqual(self.state.publish.current.plan_status, "waiting")


FIXTURE = Path(__file__).parent / "fixtures" / "preview_state" / "pair.json"


def fixture_states() -> dict[str, dict]:
    """The states of the shared fixture, made by the server's own code (the viewer's tests parse the same file)."""
    from simplecadapi.editor.explode_sidecar import part_bounds_gltf, plan_for_model

    parsed = parse_preview(P.encode_preview(pair_scene()))
    with tempfile.TemporaryDirectory() as tmp:
        (Path(tmp) / "pair.explode.json").write_text(json.dumps(PLAN), encoding="utf-8")
        outcome = plan_for_model(
            Path(tmp), "pair.py", parsed.nodes, lambda key: part_bounds_gltf(parsed.parts[key].meta, parsed.parts[key].data)
        )
    assert outcome.plan is not None
    plan = PlanState(outcome.status, outcome.revision, outcome.plan.to_wire(), None)
    publish = PublishState("server-a", "workspace-1")
    states = {"opened": publish.activate("pair.py").to_wire(), "kernel": publish.adopt_kernel(has_model=False).to_wire()}
    pending = publish.accept(publish.begin(), partial=False, plan=plan)
    states["pending"] = pending.to_wire()
    bound = publish.confirm_binding(pending.binding_id)
    assert bound is not None
    states["bound"] = bound.to_wire()
    failed = publish.finish(publish.begin(), "no_product", "ProductNotFoundError: pair.py: no product yet")
    assert failed is not None
    states["failed"] = failed.to_wire()
    states["partial"] = publish.accept(publish.begin(), partial=True, plan=plan).to_wire()
    bound = publish.accept(publish.begin(), partial=False, plan=PlanState("absent"))
    error = {
        "code": "unknown-path",
        "message": "step 1 ('move-lid'), path cover: no occurrence has this path",
        "step_index": 0,
        "step_id": "move-lid",
        "path": ["cover"],
    }
    invalid = publish.set_plan(bound.binding_id, PlanState("invalid", error=error))
    assert invalid is not None
    states["invalid_plan"] = invalid.to_wire()
    return states


class SharedFixtureTest(unittest.TestCase):
    def test_the_viewers_fixture_is_what_the_server_sends(self) -> None:
        self.assertEqual(json.loads(FIXTURE.read_text(encoding="utf-8")), fixture_states())


if __name__ == "__main__":
    unittest.main()
