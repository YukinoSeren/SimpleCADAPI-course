"""E-02c: the current instance binding, its native resolver, and the confirmation and revocation of a real binding.

Three layers, each on real code:

* :func:`simplecadapi.scene.preview.bind_scene`: instances of one definition, and two definitions of the same shape,
  resolve the same token on their own bodies and assembly matrices; every refusal has its contract code.
* the kernel side (:mod:`simplecadapi.runtime.live`): the kernel binds the scene it posted under the id the server's
  reply gave it.
* the editor server, through its real routes (the kernel side is the real ``publish_preview``; only the marimo process
  is replaced, see ``test_editor_publish_state.FakeKernel``): the settle confirms or revokes on the kernel's report, a
  late confirmation of a revoked binding reopens nothing, and ``/api/binding/resolve`` answers only for the current
  ready binding.

The two course notebooks (``pair.py`` and the U-shaped motor mount) are bound from a cold headless run as well.
"""

from __future__ import annotations

import contextlib
import json
import sys
import tempfile
import unittest
from pathlib import Path

import pytest

pytest.importorskip("starlette")

from simplecadapi._cpp.occt.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_VERTEX
from simplecadapi._cpp.occt.TopExp import TopExp_Explorer
from test_editor_publish_state import PAIR_NOTEBOOK, Page, ServerCase

import simplecadapi as scad
from simplecadapi.editor.preview_parts import parse_preview
from simplecadapi.runtime import live
from simplecadapi.scene import preview as P
from simplecadapi.scene.measure import measure_entities

REPO = Path(__file__).resolve().parents[1]
U_LINK = REPO / "examples" / "u_link_motor_mount" / "u_link_motor_mount.py"
_TOP = {"face": TopAbs_FACE, "edge": TopAbs_EDGE, "vertex": TopAbs_VERTEX}


def twins_scene() -> P.PreviewScene:
    """Two instances of ``cubeA`` (left, right) and ``cubeB``, which has the same shape: three nodes, one mesh."""
    cube_a = scad.make_part_rpart("cubeA", scad.make_box_rsolid(2, 2, 2))
    cube_b = scad.make_part_rpart("cubeB", scad.make_box_rsolid(2, 2, 2))
    twins = scad.make_assembly_rassembly("twins")
    twins = scad.add_component_rassembly(twins, cube_a, "left", scad.identity_placement_rplacement())
    twins = scad.add_component_rassembly(twins, cube_a, "right", scad.make_placement_rplacement((5, 0, 0)))
    twins = scad.add_component_rassembly(twins, cube_b, "other", scad.make_placement_rplacement((0, 7, 0)))
    return P.compile_preview(twins)


def node(scene: P.PreviewScene, occurrence_key: str) -> P.PreviewNode:
    return next(n for n in scene.nodes if n.occurrence_key == occurrence_key)


def subshapes(shape, kind: str) -> list:
    explorer, found = TopExp_Explorer(shape, _TOP[kind]), []
    while explorer.More():
        found.append(explorer.Current())
        explorer.Next()
    return found


@contextlib.contextmanager
def own_local_modules(notebook: Path):
    """Run *notebook* with its directory's local modules (``common``, ``dimensions``, ...) loaded from that directory.

    Other examples have modules of the same names (``examples/integrated_bldc_joint_actuator/common.py``); one a test
    earlier in the process imported would be found in ``sys.modules`` first.  As S-01's ``u_link_part`` fixture does,
    they are set aside for the run and put back after it, and what the run imported is dropped.
    """
    names = {path.stem for path in notebook.parent.glob("*.py")}
    saved = {name: sys.modules.pop(name, None) for name in names}
    try:
        yield
    finally:
        for name, previous in saved.items():
            if previous is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = previous


def refusal(binding: P.SceneBinding, *args: str) -> str:
    with pytest.raises(P.BindingError) as caught:
        binding.entity(*args)
    return caught.value.code


class BindSceneTest(unittest.TestCase):
    def setUp(self) -> None:
        self.scene = twins_scene()
        self.binding = P.bind_scene(self.scene, "srv:1.1.1:1", {"server_instance_id": "srv", "activation_epoch": 1, "kernel_epoch": 1})
        self.cube_a = node(self.scene, "occ/twins/left").definition_binding_key

    def test_every_node_has_an_instance_key_and_the_definition_binding_it_draws(self) -> None:
        keys = [(n.kind, n.occurrence_key, n.definition_binding_key.split("@")[0]) for n in self.scene.nodes]
        self.assertEqual(
            keys,
            [
                ("assembly-occurrence", "occ/twins/left", "def/cubeA"),
                ("assembly-occurrence", "occ/twins/right", "def/cubeA"),
                ("assembly-occurrence", "occ/twins/other", "def/cubeB"),
            ],
        )
        # cubeA and cubeB share one mesh (one part key) and are still two definition bindings
        self.assertEqual(len(self.scene.parts), 1)
        self.assertEqual(len({n.definition_binding_key for n in self.scene.nodes}), 2)
        self.assertEqual(self.binding.summary(), {"binding_id": "srv:1.1.1:1", "ok": True, "occurrences": 3, "definitions": 2, "problems": []})

    def test_the_same_token_resolves_on_each_instance_with_its_own_matrix(self) -> None:
        left = self.binding.entity("occ/twins/left", self.cube_a, "vertex", "vertex_0")
        right = self.binding.entity("occ/twins/right", self.cube_a, "vertex", "vertex_0")
        self.assertEqual((left.occurrence.node_id, right.occurrence.node_id), ("node/twins/left", "node/twins/right"))
        self.assertEqual(left.local_point_mm(), right.local_point_mm())  # one definition: one local vertex
        self.assertEqual(left.occurrence.transform["origin"], [0.0, 0.0, 0.0])
        self.assertEqual(right.occurrence.transform["origin"], [5.0, 0.0, 0.0])
        self.assertEqual(right.occurrence.matrix[0], [1.0, 0.0, 0.0, 5.0])
        self.assertEqual(right.describe()["assembly_point_mm"][0] - left.describe()["assembly_point_mm"][0], 5.0)
        # the native sub-shape is one of the instance's own body, found by OCCT and not by a string
        for entity in (left, right):
            self.assertTrue(any(entity.shape.IsSame(s) for s in subshapes(entity.occurrence.shape, "vertex")))
        # M-01 takes them as they are: the two instances' same vertex are 5 mm apart
        readings = {m.id: m.value for m in measure_entities([left.measurement_entity(), right.measurement_entity()])}
        self.assertAlmostEqual(readings["vertex_distance"], 5.0, places=9)

    def test_a_definition_of_the_same_shape_resolves_on_its_own_body(self) -> None:
        other = node(self.scene, "occ/twins/other")
        entity = self.binding.entity("occ/twins/other", other.definition_binding_key, "face", "face_0")
        self.assertIs(entity.occurrence.body, other.body)
        self.assertIsNot(entity.occurrence.body, node(self.scene, "occ/twins/left").body)
        self.assertEqual((entity.occurrence.definition_id, entity.occurrence.transform["origin"]), ("cubeB", [0.0, 7.0, 0.0]))
        self.assertFalse(entity.shape.IsSame(self.binding.entity("occ/twins/left", self.cube_a, "face", "face_0").shape))

    def test_a_wrong_definition_kind_token_or_instance_is_refused_with_its_code(self) -> None:
        self.assertEqual(refusal(self.binding, "occ/twins/other", self.cube_a, "face", "face_0"), "binding_mismatch")
        self.assertEqual(refusal(self.binding, "occ/twins/left", self.cube_a, "edge", "face_0"), "invalid_selection")
        self.assertEqual(refusal(self.binding, "occ/twins/left", self.cube_a, "solid", "solid_0"), "invalid_selection")
        self.assertEqual(refusal(self.binding, "occ/twins/left", self.cube_a, "face", "face_99"), "target_missing")
        self.assertEqual(refusal(self.binding, "occ/twins/nowhere", self.cube_a, "face", "face_0"), "target_missing")
        self.assertEqual(refusal(self.binding, "occ/twins/left", self.cube_a, "face", ""), "invalid_request")

    def test_tokens_come_from_the_body_and_a_mesh_that_does_not_match_it_is_not_bound(self) -> None:
        left = node(self.scene, "occ/twins/left")
        for kind, count in (("face", 6), ("edge", 12), ("vertex", 8)):
            tokens = self.binding.definitions[self.cube_a].tokens[kind]
            self.assertEqual(len(tokens), count)
            natives = subshapes(left.body._native_wrapped, kind)
            for token in tokens:
                shape = self.binding.entity("occ/twins/left", self.cube_a, kind, token).shape
                self.assertTrue(any(shape.IsSame(s) for s in natives), f"{kind} {token}")
        # the cached mesh of a 2 mm cube standing for a 2 x 2 x 3 body: its vertices are not where the body's are
        taller = scad.make_box_rsolid(2, 2, 3)
        scene = twins_scene()
        scene.nodes[1] = P.PreviewNode(**{**scene.nodes[1].__dict__, "body": taller})
        binding = P.bind_scene(scene, "b")
        self.assertFalse(binding.ready)
        # (the two boxes have the same token names: only where the vertices sit tells the mesh is not this body's)
        self.assertEqual(len(binding.problems), 1, binding.problems)
        self.assertIn("vertices are not where", binding.problems[0])
        self.assertFalse(binding.summary()["ok"])

    def test_keys_are_percent_encoded_and_a_key_two_nodes_claim_is_ambiguous(self) -> None:
        bodies = P.compile_open_bodies("nb", {"a/b": scad.make_box_rsolid(1, 1, 1)})
        P.add_surfaces(bodies, {"foo": scad.make_box_rsolid(1, 2, 3)._iter_faces()[0]})
        self.assertEqual([n.occurrence_key for n in bodies.nodes], ["body/nb/a%2Fb", "surface/foo"])
        self.assertEqual([n.kind for n in bodies.nodes], ["open-body", "loose-surface"])
        bound = P.bind_scene(bodies, "b")
        self.assertTrue(bound.ready, bound.problems)
        surface = bodies.nodes[1]
        self.assertEqual(bound.entity("surface/foo", surface.definition_binding_key, "face", "face_0").describe()["shape_type"], "face")
        scene = twins_scene()
        scene.nodes.append(scene.nodes[0])
        twice = P.bind_scene(scene, "b")
        self.assertEqual(refusal(twice, "occ/twins/left", self.cube_a, "face", "face_0"), "target_ambiguous")
        self.assertFalse(twice.ready)

    def test_the_header_carries_the_keys_and_the_store_keeps_them(self) -> None:
        parsed = parse_preview(P.encode_preview(self.scene))
        self.assertEqual(
            [(n["occurrence_key"], n["definition_binding_key"], n["kind"]) for n in parsed.nodes],
            [(n.occurrence_key, n.definition_binding_key, n.kind) for n in self.scene.nodes],
        )


class KernelBindingTest(unittest.TestCase):
    def setUp(self) -> None:
        live.forget_bindings()
        self.addCleanup(live.forget_bindings)

    def test_the_kernel_binds_what_the_server_bound_and_keeps_the_latest_two(self) -> None:
        scene = twins_scene()
        self.assertIsNone(live._bind_accepted(scene, {"ok": True}))  # no binding id: a partial model, a tool's POST
        for n in (1, 2, 3):
            summary = live._bind_accepted(scene, {"binding_id": f"s:1.1.{n}:{n}", "server_instance_id": "s", "activation_epoch": 1, "kernel_epoch": 1})
            self.assertEqual((summary["binding_id"], summary["ok"]), (f"s:1.1.{n}:{n}", True))
        self.assertEqual(live.bound_scene("s:1.1.3:3").identity["kernel_epoch"], 1)
        with pytest.raises(P.BindingError) as caught:
            live.bound_scene("s:1.1.1:1")  # let go
        self.assertEqual(caught.value.code, "stale_model")
        cube_a = node(scene, "occ/twins/left").definition_binding_key
        operands = [
            {"occurrence_key": key, "definition_binding_key": cube_a, "kind": "edge", "topology_token": "edge_3"}
            for key in ("occ/twins/left", "occ/twins/right")
        ]
        reply = live.describe_resolution("s:1.1.3:3", {"entities": operands})
        self.assertTrue(reply["ok"])
        self.assertEqual([e["node_id"] for e in reply["entities"]], ["node/twins/left", "node/twins/right"])
        self.assertEqual(live.describe_resolution("s:1.1.3:3", {"occurrence_key": "occ/twins/right"})["occurrence"]["matrix_mm"][0][3], 5.0)
        self.assertEqual(live.describe_resolution("s:1.1.1:1", {"entities": operands})["error_code"], "stale_model")
        self.assertEqual(live.describe_resolution("s:1.1.3:3", {"entities": []})["error_code"], "invalid_request")


class BindingOverRealRoutesTest(ServerCase):
    def setUp(self) -> None:
        super().setUp()
        live.forget_bindings()
        self.addCleanup(live.forget_bindings)
        self.kernel.binds = True
        self.kernel.scene = twins_scene()
        self.cube_a = node(self.kernel.scene, "occ/twins/left").definition_binding_key
        self.cube_b = node(self.kernel.scene, "occ/twins/other").definition_binding_key

    def query(self, state: dict, **body) -> dict:
        identity = {name: state[name] for name in ("server_instance_id", "activation_epoch", "kernel_epoch", "binding_id")}
        return {**identity, "request_id": 7, **body}

    def operand(self, occurrence: str, definition: str, kind: str = "vertex", token: str = "vertex_0") -> dict:
        return {"occurrence_key": occurrence, "definition_binding_key": definition, "kind": kind, "topology_token": token}

    def resolve(self, body: dict) -> tuple[int, dict]:
        reply = self.client.post("/api/binding/resolve", json=body)
        return reply.status_code, reply.json()

    def test_the_settle_confirms_the_kernels_binding_and_it_resolves_each_instance(self) -> None:
        self.open()
        with self.page() as socket:
            page = Page(socket)
            self.settle()
            published, _ = page.next_of("preview")
            confirmed, _ = page.next_of("preview.state")
        binding_id = published["state"]["binding_id"]
        self.assertEqual(published["state"]["binding_status"], "pending")  # the model first, then its binding
        self.assertEqual((confirmed["state"]["binding_id"], confirmed["state"]["binding_status"]), (binding_id, "ready"))
        self.assertIs(live.bound_scene(binding_id).occurrences["occ/twins/left"].body, node(self.kernel.scene, "occ/twins/left").body)
        state = confirmed["state"]

        status, reply = self.resolve(self.query(state, entities=[self.operand("occ/twins/left", self.cube_a), self.operand("occ/twins/right", self.cube_a)]))
        self.assertEqual(status, 200, reply)
        self.assertEqual((reply["binding_id"], reply["request_id"]), (binding_id, 7))  # the identity is echoed
        left, right = reply["entities"]
        self.assertEqual((left["node_id"], right["node_id"]), ("node/twins/left", "node/twins/right"))
        self.assertEqual(left["local_point_mm"], right["local_point_mm"])
        self.assertEqual((left["placement_mm"]["origin"], right["placement_mm"]["origin"]), ([0.0, 0.0, 0.0], [5.0, 0.0, 0.0]))
        self.assertEqual(right["assembly_point_mm"][0] - left["assembly_point_mm"][0], 5.0)
        status, reply = self.resolve(self.query(state, occurrence_key="occ/twins/other"))
        self.assertEqual((status, reply["occurrence"]["definition_id"], reply["occurrence"]["matrix_mm"][1][3]), (200, "cubeB", 7.0))

        refused = {
            "wrong definition": (self.query(state, entities=[self.operand("occ/twins/other", self.cube_a)]), 422, "binding_mismatch"),
            "wrong kind": (self.query(state, entities=[self.operand("occ/twins/left", self.cube_a, "edge", "face_0")]), 400, "invalid_selection"),
            "unknown token": (self.query(state, entities=[self.operand("occ/twins/left", self.cube_a, "face", "face_99")]), 422, "target_missing"),
            "unknown instance": (self.query(state, occurrence_key="occ/twins/gone"), 422, "target_missing"),
            "older kernel": ({**self.query(state, occurrence_key="occ/twins/left"), "kernel_epoch": state["kernel_epoch"] - 1}, 409, "stale_model"),
            "older activation": ({**self.query(state, occurrence_key="occ/twins/left"), "activation_epoch": 0}, 409, "stale_model"),
            "another server": ({**self.query(state, occurrence_key="occ/twins/left"), "server_instance_id": "other"}, 409, "stale_model"),
            "another binding": ({**self.query(state, occurrence_key="occ/twins/left"), "binding_id": binding_id + "x"}, 409, "stale_model"),
            "no binding": ({k: v for k, v in self.query(state, occurrence_key="occ/twins/left").items() if k != "binding_id"}, 400, "invalid_request"),
            "boolean epoch": ({**self.query(state, occurrence_key="occ/twins/left"), "activation_epoch": True}, 400, "invalid_request"),
            "no target": (self.query(state), 400, "invalid_request"),
            "no request id": ({k: v for k, v in self.query(state, occurrence_key="occ/twins/left").items() if k != "request_id"}, 400, "invalid_request"),
            "boolean request id": (self.query(state, occurrence_key="occ/twins/left") | {"request_id": True}, 400, "invalid_request"),
            "negative request id": (self.query(state, occurrence_key="occ/twins/left") | {"request_id": -1}, 400, "invalid_request"),
            "text request id": (self.query(state, occurrence_key="occ/twins/left") | {"request_id": "7"}, 400, "invalid_request"),
        }
        for name, (body, code, error) in refused.items():
            with self.subTest(name):
                status, reply = self.resolve(body)
                self.assertEqual((status, reply["ok"], reply["error_code"]), (code, False, error), reply)

    def test_a_late_confirmation_of_a_revoked_binding_reopens_nothing(self) -> None:
        """Revoke the current binding, send the same publish again, then deliver the old binding's confirmation."""
        self.open()
        with self.page() as socket:
            page = Page(socket)
            self.settle()
            first, _ = page.next_of("preview")
            ready, _ = page.next_of("preview.state")
            old = first["state"]["binding_id"]
            self.assertEqual(ready["state"]["binding_status"], "ready")
            attempt = f"{first['state']['activation_epoch']}.{first['state']['kernel_epoch']}.{first['state']['model_publish_id']}"

            self.assertTrue(self.state.revoke_binding(old, "the resolver lost the model"))
            revoked, _ = page.next_of("preview.state")
            self.assertEqual((revoked["state"]["binding_status"], revoked["state"]["binding_id"]), ("display_only", None))

            # the same attempt sent again (a retried POST): the server takes it as a new binding with a new id
            self.kernel.binds = False  # (its report is delivered below, after the late confirmation)
            resent = self.kernel.publish_preview(f"{self.state.preview_url}?publish={attempt}")
            self.assertTrue(resent["ok"])
            again, _ = page.next_of("preview")
            new = again["state"]["binding_id"]
            self.assertEqual(again["state"]["model_publish_id"], first["state"]["model_publish_id"])
            self.assertEqual(again["state"]["binding_status"], "pending")
            self.assertNotEqual(new, old)

            # the late confirmation of the revoked binding, by the server's entry and as a kernel report
            self.assertFalse(self.state.confirm_binding(old))
            self.state._settle_binding({"binding_id": old, "ok": True})
            self.assertEqual((self.state.publish.current.binding_id, self.state.publish.current.binding_status), (new, "pending"))
            self.assertFalse(self.state.publish.current.queryable)
            status, reply = self.resolve(self.query(first["state"], occurrence_key="occ/twins/left"))
            self.assertEqual((status, reply["error_code"]), (409, "stale_model"))
            status, reply = self.resolve(self.query(again["state"], occurrence_key="occ/twins/left"))
            self.assertEqual((status, reply["error_code"]), (409, "not_ready"))

            # the kernel bound the resent scene under the new id: its report confirms that binding, and only it
            self.state._settle_binding(live.bound_scene(new).summary())
            confirmed, _ = page.next_of("preview.state")
        self.assertEqual((confirmed["state"]["binding_id"], confirmed["state"]["binding_status"]), (new, "ready"))
        self.assertGreater(confirmed["state"]["transport_seq"], again["state"]["transport_seq"])
        status, reply = self.resolve(self.query(confirmed["state"], occurrence_key="occ/twins/left"))
        self.assertEqual((status, reply["occurrence"]["node_id"]), (200, "node/twins/left"))

    def test_a_binding_the_kernel_cannot_make_is_revoked_with_its_reasons(self) -> None:
        scene = twins_scene()
        scene.nodes[1] = P.PreviewNode(**{**scene.nodes[1].__dict__, "body": scad.make_box_rsolid(2, 2, 3)})
        self.kernel.scene = scene
        self.open()
        with self.page() as socket:
            page = Page(socket)
            self.settle()
            published, _ = page.next_of("preview")
            revoked, _ = page.next_of("preview.state")
        self.assertEqual(published["state"]["binding_status"], "pending")
        self.assertEqual((revoked["state"]["binding_status"], revoked["state"]["binding_id"]), ("display_only", None))
        self.assertIn("the published mesh does not match the body", revoked["state"]["publish_reason"])
        self.assertIsNotNone(self.state.latest_preview_bytes)  # still shown, never queryable
        status, reply = self.resolve(self.query(published["state"], occurrence_key="occ/twins/left"))
        self.assertEqual((status, reply["error_code"]), (409, "stale_model"))

    def test_a_new_kernel_retires_the_binding(self) -> None:
        self.open()
        self.settle()
        state = self.state.publish.current.to_wire()
        self.assertEqual(state["binding_status"], "ready")
        self.adopt()  # the kernel was replaced
        status, reply = self.resolve(self.query(state, occurrence_key="occ/twins/left"))
        self.assertEqual((status, reply["error_code"]), (409, "stale_model"))
        self.settle()  # the new kernel's publish is bound again under a new id
        current = self.state.publish.current
        self.assertEqual((current.kernel_epoch, current.binding_status), (state["kernel_epoch"] + 1, "ready"))
        self.assertNotEqual(current.binding_id, state["binding_id"])

    def test_a_kernel_that_reports_no_binding_leaves_it_pending(self) -> None:
        self.kernel.binds = False
        self.open()
        self.settle()
        current = self.state.publish.current
        self.assertEqual((current.publish_status, current.binding_status), ("complete", "pending"))
        status, reply = self.resolve(self.query(current.to_wire(), occurrence_key="occ/twins/left"))
        self.assertEqual((status, reply["error_code"]), (409, "not_ready"))


class CourseNotebookBindingTest(unittest.TestCase):
    """The two course notebooks, run cold and headless (no cell cache), bind with every token resolvable."""

    def bind(self, notebook: Path) -> tuple[P.PreviewScene, P.SceneBinding]:
        from simplecadapi.runtime.projection import find_product
        from simplecadapi.runtime.runner import run_notebook

        # the product the editor previews (not projected onto a definition, as the live kernel does)
        with own_local_modules(notebook):
            run = run_notebook(notebook, cache=False, product=False)
            scene = P.compile_preview(find_product(run.config, run.values, run.reads))
        return scene, P.bind_scene(scene, "course")

    def check_every_token(self, binding: P.SceneBinding) -> None:
        for occurrence in binding.occurrences.values():
            definition = binding.definitions[occurrence.definition_binding_key]
            for kind in P.ENTITY_KINDS:
                natives = subshapes(occurrence.shape, kind)
                tokens = definition.tokens[kind]
                self.assertTrue(tokens, f"{occurrence.occurrence_key} has no {kind}")
                for token in tokens[:: max(1, len(tokens) // 25)]:  # a spread of each kind (all of them on the pair)
                    shape = binding.entity(occurrence.occurrence_key, occurrence.definition_binding_key, kind, token).shape
                    self.assertTrue(any(shape.IsSame(s) for s in natives), f"{occurrence.occurrence_key} {kind} {token}")

    def test_the_pair(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            notebook = Path(tmp) / "pair.py"
            notebook.write_text(PAIR_NOTEBOOK, encoding="utf-8")
            _, binding = self.bind(notebook)
        self.assertTrue(binding.ready, binding.problems)
        self.assertEqual(sorted(binding.occurrences), ["occ/pair/base", "occ/pair/lid"])
        self.assertEqual(len(binding.definitions), 1)
        self.check_every_token(binding)
        base, lid = (binding.occurrences[k] for k in ("occ/pair/base", "occ/pair/lid"))
        self.assertEqual((base.transform["origin"], lid.transform["origin"]), ([0.0, 0.0, 0.0], [3.0, 0.0, 0.0]))

    def test_the_u_link_motor_mount(self) -> None:
        u_link, binding = self.bind(U_LINK)
        self.assertTrue(binding.ready, binding.problems)
        self.assertEqual(
            sorted(binding.occurrences), ["occ/u-link-motor-mount-assembly/body", "occ/u-link-motor-mount-assembly/shell"]
        )
        self.assertEqual(len(binding.definitions), 2)
        self.check_every_token(binding)
        header = json.loads(json.dumps(P.decode_preview_header(P.encode_preview(u_link))))
        self.assertEqual({n["occurrence_key"] for n in header["nodes"]}, set(binding.occurrences))


if __name__ == "__main__":
    unittest.main()
