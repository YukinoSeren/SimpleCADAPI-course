"""IA-05's minimal stable-revision transport: ``/api/model/revision``.

The route answers for the current ready binding only, after the published model's signature is known, and rechecks the
binding, preview model and source/parameter signature around E-02b's verification.  The real `pair.py` notebook is run
by E-02b; only the marimo process is replaced, as in the publish-state tests.
"""

from __future__ import annotations

import json
import unittest
from pathlib import Path

import pytest

pytest.importorskip("starlette")

import simplecadapi as scad
from simplecadapi.scene import preview as P
from simplecadapi.editor.server import _model_digests_match, _preview_mapping_complete
from simplecadapi.runtime.live import _scene_model_digest
from test_editor_publish_state import PAIR_NOTEBOOK, FakeKernel, ServerCase, pair_scene

UNVERIFIABLE_NOTEBOOK = (
    PAIR_NOTEBOOK.replace('id = "pair"', 'id = "unverifiable"').replace(
        "with app.setup:\n    import simplecadapi as scad",
        "with app.setup:\n    import importlib\n    import simplecadapi as scad\n    _dynamic = importlib.import_module(\"math\")",
    )
)


GAP_NOTEBOOK = '''# /// script
# requires-python = ">=3.10"
# dependencies = ["simplecadapi"]
#
# [tool.simplecadapi]
# id = "gap"
# revision = "1.0.0"
# ///
import marimo

app = marimo.App()

with app.setup:
    import simplecadapi as scad


@app.cell
def _():
    # ---- params: height ----
    height = 2.0
    return (height,)


@app.cell
def _(height):
    cube = scad.make_part_rpart("cube", scad.make_box_rsolid(2, 2, height))
    pair = scad.make_assembly_rassembly("gap")
    pair = scad.add_component_rassembly(pair, cube, "base", scad.identity_placement_rplacement())
    pair = scad.add_component_rassembly(pair, cube, "lid", scad.make_placement_rplacement((3, 0, 0)))
    return (pair,)


if __name__ == "__main__":
    app.run()
'''

COLON_COMPONENT = "id:1"
COLON_NOTEBOOK = (GAP_NOTEBOOK.replace('id = "gap"', 'id = "colon"').replace('rassembly("gap")', 'rassembly("colon")').replace('cube, "lid",', 'cube, "id:1",'))


def height_scene(height: float, component_id: str = "lid") -> P.PreviewScene:
    cube = scad.make_part_rpart("cube", scad.make_box_rsolid(2, 2, height))
    pair = scad.make_assembly_rassembly("gap" if component_id != COLON_COMPONENT else "colon")
    pair = scad.add_component_rassembly(pair, cube, "base", scad.identity_placement_rplacement())
    pair = scad.add_component_rassembly(pair, cube, component_id, scad.make_placement_rplacement((3, 0, 0)))
    return P.compile_preview(pair)


class ParameterFakeKernel(FakeKernel):
    """FakeKernel that reports the effective parameter values that built its scene."""

    effective_params: dict[str, float | int | bool] = {}

    def publish_preview(self, url: str, step: str = "") -> dict:
        out = super().publish_preview(url, step)
        if isinstance(out.get("binding"), dict):
            out = {**out, "binding": {**out["binding"], "effective_params": dict(self.effective_params)}}
        return out


class ModelRevisionRouteTest(ServerCase):
    def ready(self, name: str = "pair.py") -> dict:
        self.kernel.binds = True
        self.open(name)
        self.settle()
        state = self.state.publish.current.to_wire()
        self.assertEqual(state["binding_status"], "ready", state)
        signing = self.state.take_published_signing(state["binding_id"])
        self.assertIsNotNone(signing)
        self.assertTrue(signing.done.wait(5))
        return state

    @staticmethod
    def request_body(state: dict, request_id: int = 1) -> dict:
        return {
            **{name: state[name] for name in ("server_instance_id", "activation_epoch", "kernel_epoch", "binding_id")},
            "request_id": request_id,
        }

    def test_the_route_returns_the_verified_revision_of_the_current_binding(self) -> None:
        state = self.ready()
        body = self.request_body(state, 7)
        reply = self.client.post("/api/model/revision", json=body)
        self.assertEqual(reply.status_code, 200, reply.text)
        data = reply.json()
        self.assertTrue(data["ok"])
        for name in ("server_instance_id", "activation_epoch", "kernel_epoch", "binding_id", "request_id"):
            self.assertEqual(data[name], body[name])
        self.assertEqual(data["notebook"], "pair.py")
        revision = data["model_revision"]
        self.assertEqual(revision["format"], "simplecadapi.model-revision")
        self.assertEqual(revision["version"], 1)
        self.assertEqual(revision["status"], "verified", revision)
        self.assertRegex(revision["model_revision"], r"^sha256:[0-9a-f]{64}$")
        self.assertEqual(revision["problems"], [])
        # The same binding and inputs give the same stable revision.
        again = self.client.post("/api/model/revision", json=self.request_body(state, 8)).json()
        self.assertEqual(again["model_revision"]["model_revision"], revision["model_revision"])
        self.assertEqual(again["request_id"], 8)

    def test_the_route_refuses_bad_identity_missing_request_id_and_stale_bindings(self) -> None:
        state = self.ready()
        valid = self.request_body(state, 1)
        cases = [
            ("missing request id", {k: v for k, v in valid.items() if k != "request_id"}, 400, "invalid_request"),
            ("boolean request id", {**valid, "request_id": True}, 400, "invalid_request"),
            ("negative request id", {**valid, "request_id": -1}, 400, "invalid_request"),
            ("another server", {**valid, "server_instance_id": "other"}, 409, "stale_model"),
            ("older activation", {**valid, "activation_epoch": state["activation_epoch"] - 1}, 409, "stale_model"),
            ("older kernel", {**valid, "kernel_epoch": state["kernel_epoch"] - 1}, 409, "stale_model"),
            ("another binding", {**valid, "binding_id": state["binding_id"] + "x"}, 409, "stale_model"),
            ("missing binding", {k: v for k, v in valid.items() if k != "binding_id"}, 400, "invalid_request"),
        ]
        for label, body, status, code in cases:
            with self.subTest(label):
                reply = self.client.post("/api/model/revision", json=body)
                self.assertEqual(reply.status_code, status, reply.text)
                data = reply.json()
                self.assertFalse(data["ok"])
                self.assertEqual(data["error_code"], code)
        self.assertEqual(self.client.post("/api/model/revision", content=b"not json", headers={"Content-Type": "application/json"}).status_code, 400)

    def test_the_revision_is_computed_from_the_frozen_effective_parameters_of_the_live_binding(self) -> None:
        from simplecadapi.runtime.config import read_notebook_config
        from simplecadapi.runtime.params import write_saved_params
        from simplecadapi.runtime.provenance import model_revision

        (self.workspace / "gap.py").write_text(GAP_NOTEBOOK, encoding="utf-8")
        config = read_notebook_config(self.workspace / "gap.py")
        assert config is not None
        write_saved_params(config, {"height": 4.0})  # the model is built at 4 mm, before the saved value changes
        self.kernel = ParameterFakeKernel(self.client)
        self.kernel.binds = True
        self.kernel.scene = height_scene(4.0)
        self.kernel.effective_params = {"height": 4.0}
        self.open("gap.py")
        self.settle()
        state = self.state.publish.current.to_wire()
        self.assertEqual(state["binding_status"], "ready", state)
        signing = self.state.take_published_signing(state["binding_id"])
        self.assertIsNotNone(signing)
        self.assertTrue(signing.done.wait(5))

        # The model displayed at 4 mm was built before the saved parameter changed to 5 mm.
        write_saved_params(config, {"height": 5.0})
        reply = self.client.post("/api/model/revision", json=self.request_body(state))
        self.assertEqual(reply.status_code, 200, reply.text)
        revision = reply.json()["model_revision"]
        self.assertEqual(revision["status"], "verified", revision)
        recorded = revision["model_revision"]

        # The same revision is what a reopen with the 4 mm saved value computes, and it is not the 5 mm revision.
        write_saved_params(config, {"height": 4.0})
        self.assertEqual(model_revision(self.workspace / "gap.py", root=self.workspace).revision, recorded)
        write_saved_params(config, {"height": 5.0})
        self.assertNotEqual(model_revision(self.workspace / "gap.py", root=self.workspace).revision, recorded)

        # Even if the saved file says 5 mm, a frozen model/effective-parameter mismatch is refused, never stamped.
        self.kernel.scene = height_scene(5.0)
        self.kernel.effective_params = {"height": 4.0}
        self.settle()
        mismatch_state = self.state.publish.current.to_wire()
        self.assertEqual(mismatch_state["binding_status"], "ready", mismatch_state)
        # The second binding has its own background signature; wait for it, so the mismatch is reported as a stale model
        # (the digest cannot describe the 5 mm scene) rather than an unfinished signature (not_ready).
        signing = self.state.take_published_signing(mismatch_state["binding_id"])
        self.assertIsNotNone(signing)
        self.assertTrue(signing.done.wait(5))
        mismatch = self.client.post("/api/model/revision", json=self.request_body(mismatch_state))
        self.assertEqual(mismatch.status_code, 409, mismatch.text)
        self.assertEqual(mismatch.json()["error_code"], "stale_model")

    def test_source_identity_is_taken_at_run_start_and_later_disk_changes_are_rejected(self) -> None:
        path = self.workspace / "pair.py"
        path.write_text(PAIR_NOTEBOOK + "\n# label A\n", encoding="utf-8")
        self.kernel = FakeKernel(self.client)
        self.kernel.binds = True
        self.kernel.scene = pair_scene()
        self.open("pair.py")
        self.state.capture_run_inputs()  # the cell run started with source A
        path.write_text(PAIR_NOTEBOOK + "\n# label B\n", encoding="utf-8")  # changed while the run was finishing
        self.settle()
        state = self.state.publish.current.to_wire()
        self.assertEqual(state["binding_status"], "ready", state)
        signing = self.state.take_published_signing(state["binding_id"])
        self.assertIsNotNone(signing)
        self.assertTrue(signing.done.wait(5))
        reply = self.client.post("/api/model/revision", json=self.request_body(state))
        self.assertEqual(reply.status_code, 409, reply.text)
        self.assertEqual(reply.json()["error_code"], "stale_model")
        self.assertIn("inputs changed", reply.json()["message"])
        # No summary is ever issued for the later disk source B.
        self.assertFalse(reply.json().get("ok"))

    def test_rerunning_cells_does_not_recapture_the_disk_source_after_a_change(self) -> None:
        # Re-running cells of an already-loaded kernel (marimo's "run all" or "run this cell") re-executes the in-memory
        # cells; it does not reload the notebook source.  The input evidence must stay bound to the build that actually
        # loaded the model, so a disk change mid-session is refused, not silently stamped as the later source.
        path = self.workspace / "pair.py"
        path.write_text(PAIR_NOTEBOOK + "\n# label A\n", encoding="utf-8")
        self.kernel = FakeKernel(self.client)
        self.kernel.binds = True
        self.kernel.scene = pair_scene()
        self.open("pair.py")  # the build loaded source A
        self.settle()
        first = self.state.publish.current.to_wire()
        self.assertEqual(first["binding_status"], "ready", first)
        path.write_text(PAIR_NOTEBOOK + "\n# label B\n", encoding="utf-8")

        for label in ("run all cells", "run this cell"):
            with self.subTest(label):
                # Both re-run paths fire cell-status and produce a fresh binding, but neither re-captures the disk inputs.
                self.state.cell_status("cell", "running")
                self.state.cell_status("cell", "finished")
                self.settle()
                state = self.state.publish.current.to_wire()
                self.assertEqual(state["binding_status"], "ready", state)
                signing = self.state.take_published_signing(state["binding_id"])
                self.assertIsNotNone(signing)
                self.assertTrue(signing.done.wait(5))
                reply = self.client.post("/api/model/revision", json=self.request_body(state))
                self.assertEqual(reply.status_code, 409, reply.text)
                self.assertEqual(reply.json()["error_code"], "stale_model")
                self.assertFalse(reply.json().get("ok"))

    def test_a_failed_run_start_capture_is_not_repaired_by_reading_the_current_disk(self) -> None:
        path = self.workspace / "pair.py"
        path.write_text(PAIR_NOTEBOOK + "\n# label A\n", encoding="utf-8")
        self.kernel = FakeKernel(self.client)
        self.kernel.binds = True
        self.kernel.scene = pair_scene()
        original = self.state._manifest_files
        calls = 0

        def flaky(notebook, workspace):
            nonlocal calls
            calls += 1
            if calls == 1:
                return None  # the run-start read hits a transient OSError
            return original(notebook, workspace)

        self.state._manifest_files = flaky
        try:
            self.open("pair.py")  # capture_run_inputs fails once -> no frozen inputs
        finally:
            self.state._manifest_files = original
        self.assertEqual(self.state._run_inputs, None)
        self.settle()
        state = self.state.publish.current.to_wire()
        self.assertEqual(state["binding_status"], "ready", state)
        signing = self.state.take_published_signing(state["binding_id"])
        self.assertIsNotNone(signing)
        self.assertTrue(signing.done.wait(5))
        reply = self.client.post("/api/model/revision", json=self.request_body(state))
        self.assertEqual(reply.status_code, 409, reply.text)
        self.assertEqual(reply.json()["error_code"], "not_ready")
        self.assertFalse(reply.json().get("ok"))

    def test_a_genuine_reload_after_the_disk_change_issues_the_new_source(self) -> None:
        from simplecadapi.runtime.provenance import model_revision

        path = self.workspace / "pair.py"
        path.write_text(PAIR_NOTEBOOK + "\n# label A\n", encoding="utf-8")
        self.kernel = FakeKernel(self.client)
        self.kernel.binds = True
        self.kernel.scene = pair_scene()
        self.open("pair.py")  # source A
        self.settle()
        first = self.state.publish.current.to_wire()
        self.assertEqual(first["binding_status"], "ready", first)
        path.write_text(PAIR_NOTEBOOK + "\n# label B\n", encoding="utf-8")
        # A file change is a genuine rebuild: the server re-captures the inputs and the model is re-published from B.
        self.state.capture_run_inputs()
        self.settle()
        state = self.state.publish.current.to_wire()
        self.assertEqual(state["binding_status"], "ready", state)
        signing = self.state.take_published_signing(state["binding_id"])
        self.assertIsNotNone(signing)
        self.assertTrue(signing.done.wait(5))
        reply = self.client.post("/api/model/revision", json=self.request_body(state))
        self.assertEqual(reply.status_code, 200, reply.text)
        self.assertTrue(reply.json()["ok"])
        self.assertEqual(reply.json()["model_revision"]["model_revision"], model_revision(self.workspace / "pair.py", root=self.workspace).revision)

    def test_a_parameter_write_keeps_the_frozen_source_and_rejects_the_changed_disk(self) -> None:
        path = self.workspace / "pair.py"
        path.write_text(PAIR_NOTEBOOK + "\n# label A\n", encoding="utf-8")
        self.kernel = FakeKernel(self.client)
        self.kernel.binds = True
        self.kernel.scene = pair_scene()
        self.open("pair.py")  # the build loaded source A
        self.settle()
        first = self.state.publish.current.to_wire()
        self.assertEqual(first["binding_status"], "ready", first)
        path.write_text(PAIR_NOTEBOOK + "\n# label B\n", encoding="utf-8")  # an external source edit
        # A parameter write re-runs cells but does not reload the notebook source; it must not re-capture the disk.
        self.state.capture_param_inputs()
        self.settle()
        state = self.state.publish.current.to_wire()
        self.assertEqual(state["binding_status"], "ready", state)
        signing = self.state.take_published_signing(state["binding_id"])
        self.assertIsNotNone(signing)
        self.assertTrue(signing.done.wait(5))
        reply = self.client.post("/api/model/revision", json=self.request_body(state))
        self.assertEqual(reply.status_code, 409, reply.text)
        self.assertEqual(reply.json()["error_code"], "stale_model")

    def test_a_dependency_reload_keeps_the_frozen_notebook_source(self) -> None:
        path = self.workspace / "pair.py"
        path.write_text(PAIR_NOTEBOOK + "\n# label A\n", encoding="utf-8")
        self.kernel = FakeKernel(self.client)
        self.kernel.binds = True
        self.kernel.scene = pair_scene()
        self.open("pair.py")
        self.settle()
        first = self.state.publish.current.to_wire()
        self.assertEqual(first["binding_status"], "ready", first)
        path.write_text(PAIR_NOTEBOOK + "\n# label B\n", encoding="utf-8")
        # A module/declared-input reload re-reads only the dependencies; the notebook source stays frozen at A.
        self.state.capture_dependency_inputs()
        self.settle()
        state = self.state.publish.current.to_wire()
        self.assertEqual(state["binding_status"], "ready", state)
        signing = self.state.take_published_signing(state["binding_id"])
        self.assertIsNotNone(signing)
        self.assertTrue(signing.done.wait(5))
        reply = self.client.post("/api/model/revision", json=self.request_body(state))
        self.assertEqual(reply.status_code, 409, reply.text)
        self.assertEqual(reply.json()["error_code"], "stale_model")

    def test_a_cell_edit_refreshes_the_notebook_source_and_is_issued(self) -> None:
        from simplecadapi.runtime.provenance import model_revision

        path = self.workspace / "pair.py"
        path.write_text(PAIR_NOTEBOOK + "\n# label A\n", encoding="utf-8")
        self.kernel = FakeKernel(self.client)
        self.kernel.binds = True
        self.kernel.scene = pair_scene()
        self.open("pair.py")
        self.settle()
        first = self.state.publish.current.to_wire()
        self.assertEqual(first["binding_status"], "ready", first)
        path.write_text(PAIR_NOTEBOOK + "\n# label B\n", encoding="utf-8")
        # A cell edit genuinely changes the notebook source (kernel and file): refresh it and issue the new revision.
        self.state.capture_source_inputs()
        self.settle()
        state = self.state.publish.current.to_wire()
        self.assertEqual(state["binding_status"], "ready", state)
        signing = self.state.take_published_signing(state["binding_id"])
        self.assertIsNotNone(signing)
        self.assertTrue(signing.done.wait(5))
        reply = self.client.post("/api/model/revision", json=self.request_body(state))
        self.assertEqual(reply.status_code, 200, reply.text)
        self.assertTrue(reply.json()["ok"])
        self.assertEqual(reply.json()["model_revision"]["model_revision"], model_revision(self.workspace / "pair.py", root=self.workspace).revision)

    def _publish_selection(
        self, *, acknowledged: bool = True, external_edit: bool = False, idle: bool = True, failed: bool = False
    ):
        """Model the kernel's persisted selection, then publish it through the real revision route."""
        from unittest.mock import patch

        from simplecadapi.editor.server import _setup_code_of, _static_cells
        from simplecadapi.editor.selection import MARKER

        before = self.ready()
        path = self.workspace / "pair.py"
        code = f"{MARKER}\nselected_item = []"
        selection = f"@app.cell\ndef _():\n    {MARKER}\n    selected_item = []\n    return\n\n\n"
        source = PAIR_NOTEBOOK.replace("if __name__", selection + "if __name__")
        self.state._setup_code = _setup_code_of(path)
        live = _static_cells(path)
        errors = ["cell failed"] if failed else []
        live.append({"id": "pick", "name": "_", "code": code, "status": "idle", "errors": errors})

        def put_cell(code, *, cell_id):
            path.write_text(source, encoding="utf-8")
            return "pick" if acknowledged else None

        def wait_idle(timeout):
            if external_edit:
                path.write_text(source.replace("_cube =", "# external edit\n    _cube ="), encoding="utf-8")
            return idle

        with (
            patch.object(self.kernel, "put_cell", put_cell, create=True),
            patch.object(self.kernel, "wait_idle", wait_idle, create=True),
            patch.object(self.kernel, "list_cells", return_value=live),
        ):
            self.state._selection_code = code
            self.state._write_selection(self.kernel)
            self.settle()
        state = self.state.publish.current.to_wire()
        self.assertNotEqual(state["binding_id"], before["binding_id"])
        self.assertTrue(self.state.take_published_signing(state["binding_id"]).done.wait(5))
        return self.client.post("/api/model/revision", json=self.request_body(state))

    def test_completed_selection_write_is_signed_as_the_published_source(self) -> None:
        from simplecadapi.runtime.provenance import model_revision

        reply = self._publish_selection()
        self.assertEqual(reply.status_code, 200, reply.text)
        actual = reply.json()["model_revision"]
        self.assertEqual(actual["status"], "verified")
        self.assertEqual(actual["model_revision"], model_revision(self.workspace / "pair.py", root=self.workspace).revision)

    def test_unacknowledged_selection_write_does_not_refresh_source(self) -> None:
        reply = self._publish_selection(acknowledged=False)
        self.assertEqual(reply.status_code, 409, reply.text)
        self.assertEqual(reply.json()["error_code"], "stale_model")

    def test_external_edit_during_selection_write_is_not_signed(self) -> None:
        reply = self._publish_selection(external_edit=True)
        self.assertEqual(reply.status_code, 409, reply.text)
        self.assertEqual(reply.json()["error_code"], "stale_model")


    def test_selection_timeout_does_not_refresh_source(self) -> None:
        reply = self._publish_selection(idle=False)
        self.assertEqual(reply.status_code, 409, reply.text)
        self.assertEqual(reply.json()["error_code"], "stale_model")

    def test_selection_cell_error_does_not_refresh_source(self) -> None:
        reply = self._publish_selection(failed=True)
        self.assertEqual(reply.status_code, 409, reply.text)
        self.assertEqual(reply.json()["error_code"], "stale_model")
    def test_an_explicitly_saved_default_parameter_is_preserved_in_the_frozen_snapshot(self) -> None:
        from simplecadapi.runtime.config import read_notebook_config
        from simplecadapi.runtime.params import write_saved_params
        from simplecadapi.runtime.provenance import model_revision

        (self.workspace / "gap.py").write_text(GAP_NOTEBOOK, encoding="utf-8")
        config = read_notebook_config(self.workspace / "gap.py")
        assert config is not None
        write_saved_params(config, {"height": 2.0})  # explicitly saved value equal to the source default
        self.kernel = ParameterFakeKernel(self.client)
        self.kernel.binds = True
        self.kernel.scene = height_scene(2.0)
        self.kernel.effective_params = {"height": 2.0}
        self.open("gap.py")
        self.state.capture_run_inputs()
        self.settle()
        state = self.state.publish.current.to_wire()
        self.assertEqual(state["binding_status"], "ready", state)
        signing = self.state.take_published_signing(state["binding_id"])
        self.assertIsNotNone(signing)
        self.assertTrue(signing.done.wait(5))
        reply = self.client.post("/api/model/revision", json=self.request_body(state))
        self.assertEqual(reply.status_code, 200, reply.text)
        revision = reply.json()["model_revision"]
        self.assertEqual(revision["status"], "verified", revision)
        recorded = revision["model_revision"]
        self.assertEqual(recorded, model_revision(self.workspace / "gap.py", root=self.workspace).revision)
        write_saved_params(config, {})
        self.assertNotEqual(recorded, model_revision(self.workspace / "gap.py", root=self.workspace).revision)

    def test_an_unfinished_signature_returns_not_ready_without_waiting_or_running(self) -> None:
        from simplecadapi.editor.server import _Signing

        state = self.ready()
        unfinished = _Signing()  # done is never set
        self.state.register_publish_signing(state["binding_id"], unfinished)
        import time

        began = time.monotonic()
        reply = self.client.post("/api/model/revision", json=self.request_body(state))
        elapsed = time.monotonic() - began
        self.assertEqual(reply.status_code, 409, reply.text)
        self.assertEqual(reply.json()["error_code"], "not_ready")
        self.assertIn("signature", reply.json()["message"])
        self.assertLess(elapsed, 2.0)

    def test_a_component_name_with_a_colon_resolves_the_same_path_in_revision_and_live_digest(self) -> None:
        (self.workspace / "colon.py").write_text(COLON_NOTEBOOK, encoding="utf-8")
        self.kernel = ParameterFakeKernel(self.client)
        self.kernel.binds = True
        self.kernel.scene = height_scene(2.0, COLON_COMPONENT)
        self.kernel.effective_params = {"height": 2.0}
        self.open("colon.py")
        self.settle()
        state = self.state.publish.current.to_wire()
        self.assertEqual(state["binding_status"], "ready", state)
        signing = self.state.take_published_signing(state["binding_id"])
        self.assertIsNotNone(signing)
        self.assertTrue(signing.done.wait(5))
        reply = self.client.post("/api/model/revision", json=self.request_body(state))
        self.assertEqual(reply.status_code, 200, reply.text)
        self.assertEqual(reply.json()["model_revision"]["status"], "verified", reply.json())
        digest = self.state.binding_inputs(state["binding_id"])["model_digest"]
        self.assertEqual(sorted(tuple(item["path"]) for item in digest["occurrences"]), [("base",), (COLON_COMPONENT,)])

    def test_a_changed_source_signature_or_parameter_is_refused_until_the_model_is_republished(self) -> None:
        state = self.ready()
        signing = self.state.take_published_signing(state["binding_id"])
        self.assertIsNotNone(signing)
        self.assertTrue(signing.done.wait(5))
        notebook = self.workspace / "pair.py"
        original = notebook.read_text(encoding="utf-8")
        notebook.write_text(original + "\n# changed after the publish\n", encoding="utf-8")
        reply = self.client.post("/api/model/revision", json=self.request_body(state))
        self.assertEqual(reply.status_code, 409, reply.text)
        self.assertEqual(reply.json()["error_code"], "stale_model")

    def test_a_verified_revision_must_describe_the_displayed_model(self) -> None:
        state = self.ready()
        # A model with another gap is published and bound: the signature is the same file and saved params, so only
        # E-02b's model comparison can reject the revision of pair.py's 3 mm gap against the 4 mm preview on screen.
        self.kernel.scene = pair_scene(gap=4.0)
        self.settle()
        new_state = self.state.publish.current.to_wire()
        self.assertEqual(new_state["binding_status"], "ready", new_state)
        signing = self.state.take_published_signing(new_state["binding_id"])
        self.assertIsNotNone(signing)
        self.assertTrue(signing.done.wait(5))
        reply = self.client.post("/api/model/revision", json=self.request_body(new_state))
        self.assertEqual(reply.status_code, 409, reply.text)
        self.assertEqual(reply.json()["error_code"], "stale_model")
        self.assertIn("currently displayed", reply.json()["message"])
        self.assertEqual(state["binding_id"] != new_state["binding_id"], True)

    def test_an_unverifiable_notebook_returns_its_reasons(self) -> None:
        (self.workspace / "unverifiable.py").write_text(UNVERIFIABLE_NOTEBOOK, encoding="utf-8")
        state = self.ready("unverifiable.py")
        reply = self.client.post("/api/model/revision", json=self.request_body(state))
        self.assertEqual(reply.status_code, 200, reply.text)
        data = reply.json()
        self.assertTrue(data["ok"])
        self.assertEqual(data["notebook"], "unverifiable.py")
        revision = data["model_revision"]
        self.assertEqual(revision["status"], "unverifiable")
        self.assertIsNone(revision["model_revision"])
        self.assertIn("dynamic-import", [problem["code"] for problem in revision["problems"]])

    def test_model_digest_matching_covers_paths_definitions_placements_and_extra_surfaces(self) -> None:
        scene = height_scene(2.0, COLON_COMPONENT)
        digest = _scene_model_digest(scene)
        assert digest is not None
        self.assertEqual(digest["root"], "colon")
        self.assertEqual(sorted(tuple(item["path"]) for item in digest["occurrences"]), [("base",), (COLON_COMPONENT,)])
        self.assertTrue(_model_digests_match(digest, digest))

        changed = json.loads(json.dumps(digest))
        changed["occurrences"][1]["placement"]["origin"][0] = 4.0
        self.assertFalse(_model_digests_match(digest, changed))
        changed = json.loads(json.dumps(digest))
        changed["definitions"]["cube"] = "other-geometry"
        self.assertFalse(_model_digests_match(digest, changed))
        changed = json.loads(json.dumps(digest))
        changed["occurrences"] = changed["occurrences"][:1]
        self.assertFalse(_model_digests_match(digest, changed))
        self.assertFalse(_model_digests_match(digest, None))
        self.assertTrue(_preview_mapping_complete([
            {"occurrence_key": "occ/a", "definition_binding_key": "def/a@x"},
            {"occurrence_key": "occ/b", "definition_binding_key": "def/b@y"},
        ]))
        self.assertFalse(_preview_mapping_complete([{"occurrence_key": "occ/a", "definition_binding_key": "def/a@x"}, {}]))
        self.assertFalse(_preview_mapping_complete([
            {"occurrence_key": "occ/a", "definition_binding_key": "def/a@x"},
            {"occurrence_key": "occ/a", "definition_binding_key": "def/a@x"},
        ]))
        self.assertFalse(_preview_mapping_complete([]))


if __name__ == "__main__":
    unittest.main()
