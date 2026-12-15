"""E-02a: the plan file next to a notebook is read only from inside the workspace, and checked against the preview."""

from __future__ import annotations

import json
import math
import os
import sys
import tempfile
import unittest
from pathlib import Path

import simplecadapi as scad
from simplecadapi.editor.explode_sidecar import (
    NotAnAssembly,
    assembly_tree_from_preview,
    part_bounds_gltf,
    plan_for_model,
    read_sidecar,
    sidecar_name,
)
from simplecadapi.editor.explode_steps import MAX_DOCUMENT_BYTES
from simplecadapi.editor.preview_parts import parse_preview
from simplecadapi.scene import preview as P

PLAN = {
    "format": "simplecadapi.explode",
    "version": 1,
    "assemblyId": "pair",
    "steps": [{"id": "move-lid", "label": "move the lid", "moves": [{"path": ["lid"], "translationMm": [20, 0, 0]}]}],
}


def pair_preview():
    cube = scad.make_part_rpart("cube", scad.make_box_rsolid(2, 2, 2))
    pair = scad.make_assembly_rassembly("pair")
    pair = scad.add_component_rassembly(pair, cube, "base", scad.identity_placement_rplacement())
    pair = scad.add_component_rassembly(pair, cube, "lid", scad.make_placement_rplacement((3, 0, 0)))
    parsed = parse_preview(P.encode_preview(P.compile_preview(pair)))
    return parsed.nodes, lambda key: part_bounds_gltf(parsed.parts[key].meta, parsed.parts[key].data)


class ReadSidecarTest(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.workspace = self.root / "ws"
        (self.workspace / "sub").mkdir(parents=True)

    def test_the_plan_of_a_notebook_sits_beside_it(self) -> None:
        self.assertEqual(sidecar_name("pair.py"), "pair.explode.json")
        self.assertEqual(sidecar_name("sub/dir/u_link.py"), "sub/dir/u_link.explode.json")

    def test_a_plan_is_read_and_a_missing_one_is_absent(self) -> None:
        (self.workspace / "sub" / "a.explode.json").write_bytes(b"{}")
        self.assertEqual(read_sidecar(self.workspace, "sub/a.explode.json").data, b"{}")
        self.assertEqual(read_sidecar(self.workspace, "sub/b.explode.json").status, "absent")
        self.assertEqual(read_sidecar(self.workspace, "nowhere/b.explode.json").status, "absent")

    def test_escapes_are_refused(self) -> None:
        (self.root / "outside.explode.json").write_bytes(b"{}")
        for relative in ("../outside.explode.json", "/etc/passwd", "sub/../../outside.explode.json", ""):
            with self.subTest(relative):
                self.assertEqual(read_sidecar(self.workspace, relative).status, "refused")

    @unittest.skipIf(sys.platform == "win32", "symbolic links need privileges on Windows")
    def test_links_are_refused_for_the_file_and_for_every_directory(self) -> None:
        (self.root / "outside.explode.json").write_bytes(b"{}")
        os.symlink(self.root / "outside.explode.json", self.workspace / "linked.explode.json")
        os.symlink(self.root, self.workspace / "up")
        inside = self.workspace / "sub" / "real.explode.json"
        inside.write_bytes(b"{}")
        os.symlink(inside, self.workspace / "sub" / "inner.explode.json")  # even a link that stays inside
        for relative in ("linked.explode.json", "up/outside.explode.json", "sub/inner.explode.json"):
            with self.subTest(relative):
                read = read_sidecar(self.workspace, relative)
                self.assertEqual(read.status, "refused")
                self.assertIn("link", read.reason or "")

    @unittest.skipUnless(hasattr(os, "mkfifo"), "no FIFOs here")
    def test_a_special_file_is_refused_without_blocking(self) -> None:
        os.mkfifo(self.workspace / "pipe.explode.json")
        read = read_sidecar(self.workspace, "pipe.explode.json")
        self.assertEqual(read.status, "refused")
        self.assertIn("regular", read.reason or "")

    def test_a_directory_is_not_a_plan(self) -> None:
        (self.workspace / "dir.explode.json").mkdir()
        self.assertEqual(read_sidecar(self.workspace, "dir.explode.json").status, "refused")
        (self.workspace / "file").write_bytes(b"")
        self.assertEqual(read_sidecar(self.workspace, "file/x.explode.json").status, "refused")

    def test_a_plan_over_the_limit_is_refused_and_one_at_the_limit_is_read(self) -> None:
        (self.workspace / "big.explode.json").write_bytes(b" " * (MAX_DOCUMENT_BYTES + 1))
        read = read_sidecar(self.workspace, "big.explode.json")
        self.assertEqual(read.status, "refused")
        self.assertIn(str(MAX_DOCUMENT_BYTES), read.reason or "")
        (self.workspace / "edge.explode.json").write_bytes(b" " * MAX_DOCUMENT_BYTES)
        self.assertEqual(len(read_sidecar(self.workspace, "edge.explode.json").data or b""), MAX_DOCUMENT_BYTES)

    def test_the_fallback_without_dir_fd_refuses_the_same_things(self) -> None:
        from simplecadapi.editor import explode_sidecar

        (self.workspace / "ok.explode.json").write_bytes(b"{}")
        self.assertEqual(explode_sidecar._walk_checked(self.workspace, ["ok.explode.json"]).data, b"{}")
        self.assertEqual(explode_sidecar._walk_checked(self.workspace, ["none.explode.json"]).status, "absent")
        (self.workspace / "big.explode.json").write_bytes(b" " * (MAX_DOCUMENT_BYTES + 1))
        self.assertEqual(explode_sidecar._walk_checked(self.workspace, ["big.explode.json"]).status, "refused")
        if sys.platform != "win32":
            os.symlink(self.root, self.workspace / "up")
            self.assertEqual(explode_sidecar._walk_checked(self.workspace, ["up", "x.explode.json"]).status, "refused")


class TreeFromPreviewTest(unittest.TestCase):
    def test_the_pair_is_an_assembly_of_two_leaves_with_its_assembled_diagonal(self) -> None:
        nodes, bounds_of = pair_preview()
        tree = assembly_tree_from_preview(nodes, bounds_of)
        self.assertEqual((tree.root_id, tree.leaves), ("pair", (("base",), ("lid",))))
        self.assertAlmostEqual(tree.diagonal_mm, math.sqrt(5**2 + 2**2 + 2**2), places=4)  # two 2 mm cubes, 1 mm apart

    def test_a_rotated_placement_moves_the_box(self) -> None:
        cube = scad.make_part_rpart("cube", scad.make_box_rsolid(10, 2, 2))
        asm = scad.make_assembly_rassembly("asm")
        asm = scad.add_component_rassembly(asm, cube, "a", scad.identity_placement_rplacement())
        turned = scad.make_placement_rplacement((0, 0, 0), x_axis=(0, 1, 0), y_axis=(-1, 0, 0))  # +90 deg about Z
        asm = scad.add_component_rassembly(asm, cube, "b", turned)
        parsed = parse_preview(P.encode_preview(P.compile_preview(asm)))
        tree = assembly_tree_from_preview(parsed.nodes, lambda key: part_bounds_gltf(parsed.parts[key].meta, parsed.parts[key].data))
        lone = assembly_tree_from_preview(parsed.nodes[:1], lambda key: part_bounds_gltf(parsed.parts[key].meta, parsed.parts[key].data))
        self.assertAlmostEqual(lone.diagonal_mm, math.sqrt(10**2 + 2**2 + 2**2), places=4)
        self.assertGreater(tree.diagonal_mm, lone.diagonal_mm + 1.0)  # the turned bar spans Y as well

    def test_a_single_part_or_only_loose_values_is_not_an_assembly(self) -> None:
        part = scad.make_part_rpart("cube", scad.make_box_rsolid(2, 2, 2))
        parsed = parse_preview(P.encode_preview(P.compile_preview(part)))
        with self.assertRaises(NotAnAssembly):
            assembly_tree_from_preview(parsed.nodes, lambda key: None)
        loose = [{"node_id": "node/surface/foo", "part": "k"}, {"node_id": "node/nb/body:b", "part": "k"}]
        with self.assertRaises(NotAnAssembly):
            assembly_tree_from_preview(loose, lambda key: None)

    def test_surfaces_and_open_solids_beside_an_assembly_are_not_occurrences(self) -> None:
        nodes, bounds_of = pair_preview()
        extra = [{"node_id": "node/surface/foo", "part": "k"}, {"node_id": "node/pair/body:loose", "part": "k"}]
        tree = assembly_tree_from_preview(nodes + extra, bounds_of)
        self.assertEqual(tree.leaves, (("base",), ("lid",)))


class PlanForModelTest(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.workspace = Path(tmp.name).resolve()
        self.nodes, self.bounds_of = pair_preview()

    def outcome(self):
        return plan_for_model(self.workspace, "pair.py", self.nodes, self.bounds_of)

    def test_absent_ready_and_invalid(self) -> None:
        self.assertEqual(self.outcome().status, "absent")
        (self.workspace / "pair.explode.json").write_text(json.dumps(PLAN), encoding="utf-8")
        ready = self.outcome()
        self.assertEqual(ready.status, "ready")
        self.assertEqual(ready.plan.to_wire()["steps"][0]["offsetsMm"], [[20.0, 0.0, 0.0]])
        (self.workspace / "pair.explode.json").write_text(json.dumps({**PLAN, "assemblyId": "other"}), encoding="utf-8")
        wrong = self.outcome()
        self.assertEqual((wrong.status, wrong.error["code"]), ("invalid", "wrong-assembly"))
        (self.workspace / "pair.explode.json").write_text('{"format": 1, "format": 2}', encoding="utf-8")
        self.assertEqual(self.outcome().status, "invalid")

    def test_the_same_plan_and_model_give_the_same_revision(self) -> None:
        (self.workspace / "pair.explode.json").write_text(json.dumps(PLAN), encoding="utf-8")
        self.assertEqual(self.outcome().revision, self.outcome().revision)


if __name__ == "__main__":
    unittest.main()
