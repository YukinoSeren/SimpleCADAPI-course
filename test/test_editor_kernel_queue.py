"""The bridge orders complete marimo scratch transports for each kernel."""

import threading
from concurrent.futures import ThreadPoolExecutor

import pytest

from simplecadapi.editor.kernel import KernelError, KernelExecutionSuperseded, MarimoKernel


@pytest.fixture
def bridge(tmp_path):
    kernel = MarimoKernel(tmp_path / "notebook.py", server_port=40000)
    try:
        yield kernel
    finally:
        kernel.stop()


def test_timed_out_caller_does_not_close_its_transport(bridge, monkeypatch):
    entered = threading.Event()
    release = threading.Event()
    calls = []

    def transport(code, timeout):
        calls.append((code, timeout))
        if code == "active":
            entered.set()
            assert release.wait(5)
        return {"success": True, "output": "", "log": code}

    monkeypatch.setattr(bridge, "_execute", transport)
    try:
        with pytest.raises(TimeoutError):
            bridge.execute("active", timeout=0.5)
        assert entered.is_set()
        following = bridge._submit_execution("next")
        assert calls == [("active", None)]
    finally:
        release.set()
    assert following.result(5)["log"] == "next"
    assert calls == [("active", None), ("next", None)]


def test_only_an_older_pending_section_in_the_same_scope_is_replaced(bridge, monkeypatch):
    entered = threading.Event()
    release = threading.Event()
    calls = []
    scope = ("session", "binding", "section")

    def transport(code, timeout):
        calls.append(code)
        if code == "active":
            entered.set()
            assert release.wait(5)
        return {"success": True, "output": "", "log": code}

    monkeypatch.setattr(bridge, "_execute", transport)
    try:
        active = bridge._submit_execution("active", section_scope=scope)
        assert entered.wait(5)
        obsolete = bridge._submit_execution("obsolete", section_scope=scope)
        queued = [
            bridge._submit_execution("measurement"),
            bridge._submit_execution("another-session", section_scope=("other", "binding", "section")),
            bridge._submit_execution("another-binding", section_scope=("session", "other", "section")),
            bridge._submit_execution("another-section", section_scope=("session", "binding", "other")),
            bridge._submit_execution("latest", section_scope=scope),
        ]
        with pytest.raises(KernelExecutionSuperseded):
            obsolete.result(5)
        assert calls == ["active"]
        assert not active.done()
    finally:
        release.set()
    assert active.result(5)["log"] == "active"
    assert [call.result(5)["log"] for call in queued] == [
        "measurement", "another-session", "another-binding", "another-section", "latest",
    ]
    assert calls == ["active", "latest", "measurement", "another-session", "another-binding", "another-section"]


def test_stop_rejects_pending_work_and_new_submissions(bridge, monkeypatch):
    entered = threading.Event()
    release = threading.Event()
    calls = []

    def transport(code, timeout):
        calls.append(code)
        entered.set()
        assert release.wait(5)
        return {"success": True, "output": "", "log": code}

    monkeypatch.setattr(bridge, "_execute", transport)
    try:
        active = bridge._submit_execution("active")
        assert entered.wait(5)
        pending = bridge._submit_execution("pending")
        bridge.stop()
        with pytest.raises(KernelError, match="stopped"):
            pending.result(5)
        with pytest.raises(KernelError, match="stopped"):
            bridge.execute("late")
        assert not active.done()
    finally:
        release.set()
    assert active.result(5)["log"] == "active"
    assert calls == ["active"]


def test_interrupt_reaches_marimo_before_the_next_scratch_call(bridge, monkeypatch):
    entered = threading.Event()
    release_active = threading.Event()
    control_entered = threading.Event()
    release_control = threading.Event()
    calls = []

    def transport(code, timeout):
        calls.append(code)
        if code == "active":
            entered.set()
            assert release_active.wait(5)
        return {"success": True, "output": "", "log": code}

    def post(path, payload):
        calls.append(path)
        control_entered.set()
        assert release_control.wait(5)
        calls.append("interrupt-complete")
        return {}

    monkeypatch.setattr(bridge, "_execute", transport)
    monkeypatch.setattr(bridge, "_post", post)
    control = threading.Thread(target=bridge.interrupt)
    try:
        active = bridge._submit_execution("active")
        assert entered.wait(5)
        following = bridge._submit_execution("next")
        control.start()
        assert control_entered.wait(5)
        release_active.set()
        assert active.result(5)["log"] == "active"
    finally:
        release_active.set()
        release_control.set()
        if control.ident is not None:
            control.join(5)
    assert following.result(5)["log"] == "next"
    assert calls == ["active", "/api/kernel/interrupt", "interrupt-complete", "next"]


def test_interrupt_during_stale_query_stops_the_follow_up_round(bridge, monkeypatch):
    stale_query = threading.Event()
    release_query = threading.Event()
    calls = []

    def transport(code, timeout):
        if "SCA-STALE" in code:
            calls.append("stale-query")
            stale_query.set()
            assert release_query.wait(5)
            log = 'SCA-STALE ["a"]'
        else:
            calls.append("follow-up")
            log = "SCA-IDLE"
        return {"success": True, "output": "", "log": log}

    monkeypatch.setattr(bridge, "_execute", transport)
    monkeypatch.setattr(bridge, "_post", lambda path, payload: {})
    with ThreadPoolExecutor(max_workers=1) as caller:
        settle = caller.submit(bridge.run_until_settled, [])
        try:
            assert stale_query.wait(5)
            bridge.interrupt()
        finally:
            release_query.set()
        settle.result(5)
    assert calls == ["stale-query"]


def test_interrupt_skips_an_already_queued_follow_up_but_keeps_other_work(bridge, monkeypatch):
    entered = threading.Event()
    release_active = threading.Event()
    follow_up_queued = threading.Event()
    calls = []
    submit = bridge._submit_execution

    def transport(code, timeout):
        calls.append(code)
        if code == "active":
            entered.set()
            assert release_active.wait(5)
        return {"success": True, "output": "", "log": "SCA-IDLE"}

    def signal_submission(code, **kwargs):
        future = submit(code, **kwargs)
        if "ctx.run_cell('stale')" in code:
            follow_up_queued.set()
        return future

    monkeypatch.setattr(bridge, "_execute", transport)
    monkeypatch.setattr(bridge, "_post", lambda path, payload: {})
    monkeypatch.setattr(bridge, "_submit_execution", signal_submission)
    monkeypatch.setattr(bridge, "stale_cells", lambda: ["stale"])
    with ThreadPoolExecutor(max_workers=1) as caller:
        active = submit("active")
        try:
            assert entered.wait(5)
            settle = caller.submit(bridge.run_until_settled, [])
            assert follow_up_queued.wait(5)
            other = submit("other")
            bridge.interrupt()
        finally:
            release_active.set()
        active.result(5)
        other.result(5)
        settle.result(5)
    assert calls == ["active", "other"]


def test_lod_refinement_waits_behind_existing_scratch_work(bridge, monkeypatch):
    entered = threading.Event()
    release = threading.Event()
    lod_queued = threading.Event()
    calls = []

    def transport(code, timeout):
        if code == "active":
            calls.append(code)
            entered.set()
            assert release.wait(5)
        else:
            assert "preview_refined" in code
            calls.append("lod")
        return {"success": True, "output": "", "log": ""}

    submit = bridge._submit_execution

    def observe_submit(code, **options):
        future = submit(code, **options)
        if "preview_refined" in code:
            lod_queued.set()
        return future

    monkeypatch.setattr(bridge, "_execute", transport)
    monkeypatch.setattr(bridge, "_submit_execution", observe_submit)
    with ThreadPoolExecutor(max_workers=1) as caller:
        try:
            active = bridge._submit_execution("active")
            assert entered.wait(5)
            lod = caller.submit(bridge.refine_preview, ["part"], 0.02, 0.1)
            assert lod_queued.wait(5)
            assert calls == ["active"]
        finally:
            release.set()
        assert active.result(5)["success"] is True
        assert lod.result(5) is None
        assert calls == ["active", "lod"]


def test_delayed_preview_caller_cannot_restore_a_stale_cell_listing(bridge, monkeypatch):
    preview_finished = threading.Event()
    preview_caller_can_return = threading.Event()

    def transport(code, timeout):
        if "SCA-PREVIEWED" in code:
            log = '[{"id": "old"}]\nSCA-PREVIEWED 1 1 20'
        else:
            log = '[{"id": "new"}]'
        return {"success": True, "output": "", "log": log}

    submit = bridge._submit_execution

    def delay_preview_caller(code, **options):
        future = submit(code, **options)
        if "SCA-PREVIEWED" in code:
            future.result(5)
            preview_finished.set()
            assert preview_caller_can_return.wait(5)
        return future

    monkeypatch.setattr(bridge, "_execute", transport)
    monkeypatch.setattr(bridge, "_submit_execution", delay_preview_caller)
    with ThreadPoolExecutor(max_workers=1) as caller:
        try:
            preview = caller.submit(bridge.publish_preview, "http://example.test/preview")
            assert preview_finished.wait(5)
            bridge.execute("a cell was edited")
        finally:
            preview_caller_can_return.set()
        assert preview.result(5)["ok"] is True
    assert bridge.list_cells() == [{"id": "new"}]


def _held_queue():
    """A queue whose first call ("busy") is held until the returned event is set."""
    from simplecadapi.editor._kernel_queue import KernelExecutionQueue

    queue = KernelExecutionQueue()
    entered, release = threading.Event(), threading.Event()
    calls: list[str] = []

    def busy():
        calls.append("busy")
        entered.set()
        assert release.wait(5)
        return {"log": "busy"}

    queue.enqueue(busy, label="busy")
    assert entered.wait(5)
    return queue, release, calls


def _call(name, calls):
    def run():
        calls.append(name)
        return {"log": name}

    return run


def test_a_late_cancel_of_a_replaced_ticket_only_touches_that_ticket():
    queue, release, calls = _held_queue()
    scope = ("page", "binding", "section")
    a = queue.enqueue(_call("A", calls), section_scope=scope, request_id=1, label="A")
    b = queue.enqueue(_call("B", calls), section_scope=scope, request_id=2, label="B")
    assert a.state == "superseded"
    assert a.cancel("disconnect") == "ended"  # the late disconnect of A
    assert b.state == "pending"
    release.set()
    assert b.result(5)["log"] == "B"
    with pytest.raises(KernelExecutionSuperseded):
        a.result(5)
    assert calls == ["busy", "B"]
    assert [(e.event, e.detail.get("effect")) for e in queue.events if e.ticket == a.id] == [
        ("queued", None), ("superseded", None), ("cancel", "ended"),
    ]
    queue.close()


def test_a_ticket_refused_by_its_check_or_stopped_before_its_send_never_reaches_the_kernel():
    from simplecadapi.editor._kernel_queue import KernelExecutionRefused, KernelStopped

    queue, release, calls = _held_queue()
    stale = queue.enqueue(_call("stale", calls), label="stale", validate=lambda: KernelExecutionRefused("stale_model", "moved on"))
    fresh = queue.enqueue(_call("fresh", calls), label="fresh", validate=lambda: None)
    release.set()
    with pytest.raises(KernelExecutionRefused) as refused:
        stale.result(5)
    assert refused.value.code == "stale_model"
    assert fresh.result(5)["log"] == "fresh"
    assert calls == ["busy", "fresh"]
    assert stale.inner_id is None and fresh.inner_id is not None

    claimed, go_on = threading.Event(), threading.Event()

    def hold(stage, ticket):
        if stage == "claimed" and ticket.label == "late":
            claimed.set()
            assert go_on.wait(5)

    queue.checkpoint = hold
    late = queue.enqueue(_call("late", calls), label="late")
    assert claimed.wait(5)
    queue.close()  # the kernel stops between the claim and the send authorization
    go_on.set()
    with pytest.raises(KernelStopped):
        late.result(5)
    assert calls == ["busy", "fresh"]


def test_a_timed_out_wait_cancels_a_call_that_was_not_sent(bridge, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    calls = []

    def transport(code, timeout):
        calls.append(code)
        if code == "active":
            entered.set()
            assert release.wait(5)
        return {"success": True, "output": "", "log": code}

    monkeypatch.setattr(bridge, "_execute", transport)
    try:
        active = bridge._submit_execution("active")
        assert entered.wait(5)
        with pytest.raises(TimeoutError):
            bridge.execute("waiting", timeout=0.2)
    finally:
        release.set()
    active.result(5)
    assert bridge._submit_execution("after").result(5)["log"] == "after"
    assert calls == ["active", "after"]  # the call whose caller gave up was never sent
    assert [e.detail["effect"] for e in bridge.execution_log if e.event == "cancel"] == ["removed"]


def test_a_live_section_scope_keeps_its_latest_request_however_many_other_scopes_come_and_go(monkeypatch):
    from simplecadapi.editor import _kernel_queue

    monkeypatch.setattr(_kernel_queue, "_LATEST_KEPT", 8)
    queue, release, calls = _held_queue()
    live = ("page", "binding", "section")
    b = queue.enqueue(_call("B", calls), section_scope=live, request_id=2, label="B")
    for n in range(50):  # other sessions, each queued and given up
        queue.enqueue(_call(f"o{n}", calls), section_scope=("page", "binding", f"other-{n}"), request_id=1).cancel("disconnect")
    assert len(queue._latest) <= 8 and live in queue._latest
    late = queue.enqueue(_call("A", calls), section_scope=live, request_id=1, label="A")  # the late older request
    with pytest.raises(KernelExecutionSuperseded):
        late.result(5)
    release.set()
    assert b.result(5)["log"] == "B" and b.is_latest()
    assert calls == ["busy", "B"]
    queue.close()
