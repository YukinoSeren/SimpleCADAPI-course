"""IA-05's minimal stable-revision transport: ``/api/model/revision``.

The route answers for the current ready binding only, after the published model's signature is known, and rechecks the
binding, preview model and source/parameter signature around E-02b's verification.  The real `pair.py` notebook is run
by E-02b; only the marimo process is replaced, as in the publish-state tests.
"""

from __future__ import annotations

import unittest
from pathlib import Path

import pytest

pytest.importorskip("starlette")

from simplecadapi.editor.server import _revision_model_matches_preview
from test_editor_publish_state import PAIR_NOTEBOOK, ServerCase, pair_scene

UNVERIFIABLE_NOTEBOOK = (
    PAIR_NOTEBOOK.replace('id = "pair"', 'id = "unverifiable"').replace(
        "with app.setup:\n    import simplecadapi as scad",
        "with app.setup:\n    import importlib\n    import simplecadapi as scad\n    _dynamic = importlib.import_module(\"math\")",
    )
)


class ModelRevisionRouteTest(ServerCase):
    def ready(self, name: str = "pair.py") -> dict:
        self.kernel.binds = True
        self.open(name)
        self.settle()
        state = self.state.publish.current.to_wire()
        self.assertEqual(state["binding_status"], "ready", state)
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

    def test_a_parameter_change_still_being_applied_is_not_ready(self) -> None:
        state = self.ready()
        with self.state._rebuild_cond:
            self.state._pending_params["gap"] = 4.0
        try:
            reply = self.client.post("/api/model/revision", json=self.request_body(state))
        finally:
            with self.state._rebuild_cond:
                self.state._pending_params.clear()
        self.assertEqual(reply.status_code, 409, reply.text)
        self.assertEqual(reply.json()["error_code"], "not_ready")
        self.assertIn("parameters", reply.json()["message"])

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

    def test_preview_matching_covers_paths_definitions_and_placements(self) -> None:
        from simplecadapi.runtime.provenance import ModelRevision

        scene = pair_scene()
        payload = {
            "model": {
                "root": "pair",
                "occurrences": [
                    {
                        "path": ["base"], "definition": "cube",
                        "placement": {"origin": [0, 0, 0], "x_axis": [1, 0, 0], "y_axis": [0, 1, 0], "z_axis": [0, 0, 1]},
                    },
                    {
                        "path": ["lid"], "definition": "cube",
                        "placement": {"origin": [3, 0, 0], "x_axis": [1, 0, 0], "y_axis": [0, 1, 0], "z_axis": [0, 0, 1]},
                    },
                ],
            }
        }
        revision = ModelRevision("verified", "sha256:" + "a" * 64, None, (), payload)  # type: ignore[arg-type]
        nodes = [
            {
                "kind": "assembly-occurrence", "occurrence_key": "occ/pair/base", "definition_id": "cube",
                "transform": {"origin": [0.0, 0.0, 0.0], "x_axis": [1.0, 0.0, 0.0], "y_axis": [0.0, 1.0, 0.0], "z_axis": [0.0, 0.0, 1.0]},
            },
            {
                "kind": "assembly-occurrence", "occurrence_key": "occ/pair/lid", "definition_id": "cube",
                "transform": {"origin": [3.0, 0.0, 0.0], "x_axis": [1.0, 0.0, 0.0], "y_axis": [0.0, 1.0, 0.0], "z_axis": [0.0, 0.0, 1.0]},
            },
        ]
        self.assertTrue(_revision_model_matches_preview(revision, nodes))
        # A loose surface drawn beside the product is not a model occurrence and must not block the revision gate.
        self.assertTrue(_revision_model_matches_preview(revision, [
            *nodes, {"kind": "loose-surface", "occurrence_key": "surface/note", "definition_id": "note"},
        ]))
        self.assertFalse(_revision_model_matches_preview(revision, [
            nodes[0], {**nodes[1], "transform": {**nodes[1]["transform"], "origin": [4.0, 0.0, 0.0]}},
        ]))
        self.assertFalse(_revision_model_matches_preview(revision, [nodes[0], {**nodes[1], "definition_id": "other"}]))
        self.assertFalse(_revision_model_matches_preview(revision, [nodes[0]]))
        self.assertFalse(_revision_model_matches_preview(ModelRevision("unverifiable", None, None), nodes))  # type: ignore[arg-type]


if __name__ == "__main__":
    unittest.main()
