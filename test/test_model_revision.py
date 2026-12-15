"""E-02b: a stable model revision from frozen declared inputs, and the gate a formal record import uses.

The two course notebooks are used as they are: the two-part ``pair.py`` of the design (docs/designs/zxr.md, 7.5) and
the U-shaped motor mount of ``examples/u_link_motor_mount`` (its five declared files copied, nothing else).  "Cold"
means a new Python process on a fresh copy of the declared files: no cell cache, no module or ``use`` memo.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from simplecadapi.runtime import provenance
from simplecadapi.runtime.config import read_notebook_config
from simplecadapi.runtime.params import write_saved_params
from simplecadapi.runtime.provenance import (
    check_record_revision,
    declared_manifest,
    model_revision,
)

REPO = Path(__file__).resolve().parents[1]
U_LINK = REPO / "examples" / "u_link_motor_mount"
U_FILES = ("u_link_motor_mount.py", "u_link.py", "shell.py", "common.py", "dimensions.py")

HEADER = '''# /// script
# requires-python = ">=3.10"
# dependencies = ["simplecadapi"]
#
# [tool.simplecadapi]
# id = "{id}"
# revision = "1.0.0"{extra}
# ///
import marimo

app = marimo.App()


with app.setup:
    import simplecadapi as scad
'''

PAIR = HEADER.format(id="pair", extra="") + '''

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


def gap_notebook(extra: str = "", body: str = "") -> str:
    """A pair whose gap is a top-level value (so an override changes it), with optional header and cell lines."""
    return HEADER.format(id="gap", extra=extra) + f'''

@app.cell
def _():
    # ---- params ----
    gap = 3.0
    return (gap,)


@app.cell
def _(gap):
{body}    _cube = scad.make_part_rpart("cube", scad.make_box_rsolid(2, 2, 2))
    _asm = scad.make_assembly_rassembly("gap")
    _asm = scad.add_component_rassembly(_asm, _cube, "base", scad.identity_placement_rplacement())
    asm = scad.add_component_rassembly(_asm, _cube, "lid", scad.make_placement_rplacement((gap, 0, 0)))
    return (asm,)


if __name__ == "__main__":
    app.run()
'''


def cold(notebook: Path) -> dict:
    """The revision of *notebook* made by a new Python process (the same interpreter and import path)."""
    reply = subprocess.run(
        [sys.executable, "-m", "simplecadapi.runtime.provenance", str(notebook)],
        check=False,  # a refusal exits 1 and still prints its reply
        capture_output=True,
        text=True,
        timeout=600,
        env={**os.environ, "PYTHONPATH": os.pathsep.join(p for p in sys.path if p)},
        cwd=notebook.parent,
    )
    if not reply.stdout:
        raise AssertionError(reply.stderr[-2000:])
    return json.loads(reply.stdout)


def cli(notebook: Path) -> tuple[int, dict]:
    """The CLI's exit status and JSON reply for *notebook* (which need not exist)."""
    reply = subprocess.run(
        [sys.executable, "-m", "simplecadapi.runtime.provenance", str(notebook)],
        check=False,
        capture_output=True,
        text=True,
        timeout=600,
        env={**os.environ, "PYTHONPATH": os.pathsep.join(p for p in sys.path if p)},
    )
    if not reply.stdout:
        raise AssertionError(reply.stderr[-2000:])
    return reply.returncode, json.loads(reply.stdout)


def lid_origin(result) -> list[float]:
    """Where a revision's model put the lid of a gap or pair notebook."""
    return next(o["placement"]["origin"] for o in result.payload["model"]["occurrences"] if o["path"] == ["lid"])


class Workspace(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()

    def write(self, relative: str, text: str) -> Path:
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        return path

    def copy_u_link(self, into: str) -> Path:
        target = self.root / into
        target.mkdir(parents=True)
        for name in U_FILES:
            shutil.copy(U_LINK / name, target / name)
        return target / "u_link_motor_mount.py"


class ManifestTest(Workspace):
    def test_the_pair_declares_only_itself(self) -> None:
        manifest = declared_manifest(self.write("pair.py", PAIR))
        self.assertEqual([(f.path, f.role) for f in manifest.files], [("pair.py", "notebook")])
        self.assertEqual((manifest.notebook_id, manifest.notebooks, manifest.problems), ("pair", ("pair.py",), ()))

    def test_the_u_link_declares_its_two_children_and_their_two_modules(self) -> None:
        manifest = declared_manifest(self.copy_u_link("u"))
        self.assertEqual(
            [(f.path, f.role) for f in manifest.files],
            [
                ("common.py", "module"),
                ("dimensions.py", "module"),
                ("shell.py", "notebook"),
                ("u_link.py", "notebook"),
                ("u_link_motor_mount.py", "notebook"),
            ],
        )
        self.assertEqual(manifest.notebooks, ("u_link_motor_mount.py", "u_link.py", "shell.py"))
        self.assertEqual(manifest.problems, ())

    def test_paths_are_relative_to_the_root_given(self) -> None:
        notebook = self.copy_u_link("sub/u")
        manifest = declared_manifest(notebook, self.root)
        self.assertEqual(manifest.notebook, "sub/u/u_link_motor_mount.py")
        self.assertIn("sub/u/dimensions.py", manifest.paths())

    def test_what_a_static_manifest_cannot_follow_is_reported(self) -> None:
        dynamic = self.write("dyn.py", gap_notebook(body='    _child = scad.use("ch" + "ild.py")\n    import importlib\n    importlib.import_module("dims")\n'))
        codes = sorted(problem.code for problem in declared_manifest(dynamic).problems)
        self.assertEqual(codes, ["dynamic-import", "dynamic-use"])
        missing = self.write("missing.py", gap_notebook(extra='\n# inputs = ["data/profile.csv"]'))
        self.assertEqual([(p.code, p.file) for p in declared_manifest(missing).problems], [("missing", "data/profile.csv")])
        outside = self.write("in/out.py", gap_notebook(body='    _child = scad.use("../pair.py")\n'))
        self.write("pair.py", PAIR)
        self.assertEqual([p.code for p in declared_manifest(outside).problems], ["outside-root"])


class ColdReopenTest(Workspace):
    def test_the_pair_gives_the_same_revision_from_two_cold_starts_on_fresh_copies(self) -> None:
        first = cold(self.write("a/pair.py", PAIR))
        again = cold(self.write("b/pair.py", PAIR))
        self.assertEqual(first["status"], "verified", first["problems"])
        self.assertRegex(first["model_revision"], r"^sha256:[0-9a-f]{64}$")
        self.assertEqual(first["model_revision"], again["model_revision"])
        self.assertEqual(first["manifest"], again["manifest"])

    def test_the_u_link_gives_the_same_revision_from_two_cold_starts_on_fresh_copies(self) -> None:
        first = cold(self.copy_u_link("a"))
        again = cold(self.copy_u_link("b"))
        self.assertEqual(first["status"], "verified", first["problems"])
        self.assertEqual(first["model_revision"], again["model_revision"])
        self.assertEqual([f["path"] for f in first["manifest"]["files"]], sorted(U_FILES))
        self.assertEqual(first["manifest"], again["manifest"])


class RevisionTest(Workspace):
    def test_a_dependency_edit_changes_the_revision_even_when_the_geometry_is_the_same(self) -> None:
        notebook = self.copy_u_link("u")
        before = model_revision(notebook)
        self.assertEqual(before.status, "verified", before.problems)
        dimensions = notebook.parent / "dimensions.py"
        dimensions.write_text(dimensions.read_text(encoding="utf-8") + "\n# a comment: same numbers, same geometry\n", encoding="utf-8")
        after = model_revision(notebook)
        self.assertEqual(after.status, "verified", after.problems)
        self.assertEqual(after.payload["model"], before.payload["model"])  # the geometry did not change
        self.assertNotEqual(after.revision, before.revision)  # the revision did
        self.assertEqual(check_record_revision({"modelRevision": before.revision}, after).verdict, "different")

    def test_the_model_and_the_parameters_are_in_the_revision(self) -> None:
        notebook = self.write("gap.py", gap_notebook())
        plain = model_revision(notebook)
        moved = model_revision(notebook, overrides={"gap": 4.0})
        self.assertEqual((plain.status, moved.status), ("verified", "verified"))
        self.assertNotEqual(plain.payload["model"], moved.payload["model"])
        self.assertNotEqual(plain.revision, moved.revision)
        self.assertEqual(lid_origin(moved), [4.0, 0.0, 0.0])
        self.assertEqual(moved.payload["parameters"], {"saved": {}, "overrides": {"gap": 4.0}, "values": {"gap": 4.0}})
        self.assertEqual(model_revision(notebook, overrides={"gap": object()}).problems[0].code, "override")

    def test_a_saved_value_other_than_the_default_builds_the_model_it_signs(self) -> None:
        # the reviewer's case: the default gap is 3 mm, the editor saved 4 mm
        notebook = self.write("gap.py", gap_notebook())
        default = model_revision(notebook)
        self.assertEqual((lid_origin(default), default.payload["parameters"]["values"]), ([3.0, 0.0, 0.0], {"gap": 3.0}))
        config = read_notebook_config(notebook)
        assert config is not None
        write_saved_params(config, {"gap": 4.0})  # what the editor saves
        saved = model_revision(notebook)
        self.assertEqual(saved.status, "verified", saved.problems)
        self.assertEqual(lid_origin(saved), [4.0, 0.0, 0.0])  # the run took the saved value...
        self.assertEqual(saved.payload["parameters"], {"saved": {"gap": 4.0}, "overrides": {}, "values": {"gap": 4.0}})
        self.assertNotEqual(saved.revision, default.revision)  # ...and the revision says so
        # the same parameters and geometry reached by an override give the same model, but not the same revision:
        # where the value came from is part of what the record was made against
        overridden = model_revision(notebook, overrides={"gap": 4.0})
        self.assertEqual(overridden.payload["model"], saved.payload["model"])
        self.assertEqual(overridden.payload["parameters"]["values"], {"gap": 4.0})
        # an override wins over a saved value, as in the editor
        both = model_revision(notebook, overrides={"gap": 5.0})
        self.assertEqual((lid_origin(both), both.payload["parameters"]["values"]), ([5.0, 0.0, 0.0], {"gap": 5.0}))

    def test_a_run_made_elsewhere_cannot_be_passed_in(self) -> None:
        # the reviewer's other case: a 3 mm run passed with overrides={"gap": 4.0} gave a verified 4 mm revision.  The
        # revision now makes its own run, with the parameters it digests; there is no way to hand it another one.
        from simplecadapi.runtime.runner import run_notebook

        notebook = self.write("gap.py", gap_notebook())
        stale = run_notebook(notebook, cache=False, product=False)
        with self.assertRaises(TypeError):
            model_revision(notebook, overrides={"gap": 4.0}, run=stale)  # type: ignore[call-arg]
        fresh = model_revision(notebook, overrides={"gap": 4.0})
        self.assertEqual((lid_origin(fresh), fresh.payload["parameters"]["values"]), ([4.0, 0.0, 0.0], {"gap": 4.0}))

    def test_a_headless_run_takes_saved_values_only_when_asked_and_never_with_the_cache(self) -> None:
        from simplecadapi.runtime.runner import run_notebook

        notebook = self.write("gap.py", gap_notebook())
        config = read_notebook_config(notebook)
        assert config is not None
        write_saved_params(config, {"gap": 4.0})
        self.assertEqual(run_notebook(notebook, cache=False, product=False).values["gap"], 3.0)
        self.assertEqual(run_notebook(notebook, cache=False, product=False, saved=True).values["gap"], 4.0)
        with self.assertRaises(ValueError):
            run_notebook(notebook, saved=True)

    def test_a_declared_input_is_digested_and_an_undeclared_one_refuses_the_proof(self) -> None:
        reads = (
            "    from pathlib import Path as _Path\n"
            "    from simplecadapi.runtime.deps import record_dependencies as _record\n"
            "    _record([_Path(__file__).parent / 'data' / 'profile.csv'])  # an SDK reader reports the file it read\n"
        )
        self.write("data/profile.csv", "x,y\n0,0\n")
        undeclared = model_revision(self.write("undeclared.py", gap_notebook(body=reads)))
        self.assertEqual(undeclared.status, "unverifiable")
        self.assertIsNone(undeclared.revision)
        self.assertEqual([(p.code, p.file) for p in undeclared.problems], [("undeclared", "data/profile.csv")])
        declared_path = self.write("declared.py", gap_notebook(extra='\n# inputs = ["data/profile.csv"]', body=reads))
        declared = model_revision(declared_path)
        self.assertEqual(declared.status, "verified", declared.problems)
        self.assertIn(("data/profile.csv", "input"), [(f.path, f.role) for f in declared.manifest.files])
        self.write("data/profile.csv", "x,y\n0,1\n")
        self.assertNotEqual(model_revision(declared_path).revision, declared.revision)

    def test_a_file_that_changes_while_the_model_is_built_refuses_the_proof(self) -> None:
        notebook = self.write("pair.py", PAIR)
        from simplecadapi.runtime import runner

        real = runner.run_notebook

        def edited_meanwhile(*args, **kwargs):
            run = real(*args, **kwargs)
            notebook.write_text(PAIR + "\n# edited during the run\n", encoding="utf-8")
            return run

        with mock.patch.object(runner, "run_notebook", edited_meanwhile):
            result = model_revision(notebook)
        self.assertEqual((result.status, [p.code for p in result.problems]), ("unverifiable", ["changed"]))

    def test_an_sdk_version_that_cannot_be_told_refuses_the_proof(self) -> None:
        notebook = self.write("pair.py", PAIR)
        profile = dict(provenance.generator_profile())
        profile["simplecadapi_version"] = "0.0.0+local"
        with mock.patch.object(provenance, "generator_profile", return_value=profile):
            result = model_revision(notebook)
        self.assertEqual((result.status, [p.code for p in result.problems]), ("unverifiable", ["sdk-version"]))

    def test_a_failing_notebook_or_one_without_a_product_has_no_revision(self) -> None:
        failing = self.write("fail.py", gap_notebook(body="    raise RuntimeError('broken')\n"))
        self.assertEqual([p.code for p in model_revision(failing).problems], ["run-failed"])
        empty = self.write("empty.py", HEADER.format(id="empty", extra="") + "\n\n@app.cell\ndef _():\n    x = 1\n    return (x,)\n")
        self.assertEqual([p.code for p in model_revision(empty).problems], ["no-product"])


class EntryTest(Workspace):
    def entries(self) -> dict[str, Path]:
        return {
            "missing": self.root / "missing.py",
            "not-a-notebook": self.write("invalid.py", "x = 1\n"),
            "bad-table": self.write("bad.py", '# /// script\n# [tool.simplecadapi]\n# kind = "nonsense"\n# ///\nx = 1\n'),
        }

    def test_a_missing_or_invalid_notebook_is_unverifiable_not_an_exception(self) -> None:
        expected = {"missing": "missing", "not-a-notebook": "not-a-notebook", "bad-table": "not-a-notebook"}
        for name, path in self.entries().items():
            with self.subTest(name):
                result = model_revision(path)
                self.assertEqual((result.status, result.revision), ("unverifiable", None))
                self.assertEqual([(p.code, p.file) for p in result.problems], [(expected[name], path.name)])
                self.assertIsNone(result.manifest.notebook_id)
                self.assertEqual(result.to_wire()["model_revision"], None)
                self.assertEqual(declared_manifest(path).problems, result.problems)

    def test_the_cli_prints_the_same_refusal_and_exits_non_zero(self) -> None:
        for name, path in self.entries().items():
            with self.subTest(name):
                code, reply = cli(path)
                self.assertEqual(code, 1)
                self.assertEqual((reply["status"], reply["model_revision"]), ("unverifiable", None))
                self.assertEqual(reply["problems"], [p.to_wire() for p in model_revision(path).problems])

    def test_a_used_notebook_that_is_missing_is_named(self) -> None:
        result = model_revision(self.write("top.py", gap_notebook(body='    _child = scad.use("gone.py")\n')))
        self.assertEqual(result.status, "unverifiable")
        self.assertIn(("missing", "gone.py"), [(p.code, p.file) for p in result.problems])


class RecordGateTest(Workspace):
    def test_same_different_unverifiable_old_signature_and_malformed(self) -> None:
        current = model_revision(self.write("pair.py", PAIR))
        self.assertTrue(check_record_revision({"modelRevision": current.revision}, current).accepted)
        other = "sha256:" + "0" * 64
        self.assertEqual(check_record_revision({"modelRevision": other}, current).verdict, "different")
        legacy = check_record_revision({"previewSignature": "abc", "nodeId": "node/pair/lid"}, current)
        self.assertEqual((legacy.verdict, legacy.accepted), ("legacy-signature", False))
        for bad in ({}, {"modelRevision": 3}, {"modelRevision": "sha256:XYZ"}, {"modelRevision": "md5:" + "0" * 32}):
            self.assertEqual(check_record_revision(bad, current).verdict, "malformed", bad)
        unverifiable = model_revision(self.write("dyn.py", gap_notebook(body='    _c = scad.use("a" + ".py")\n')))
        verdict = check_record_revision({"modelRevision": current.revision}, unverifiable)
        self.assertEqual(verdict.verdict, "unverifiable")
        self.assertIn("dynamic-use", [p.code for p in verdict.problems])


if __name__ == "__main__":
    unittest.main()
