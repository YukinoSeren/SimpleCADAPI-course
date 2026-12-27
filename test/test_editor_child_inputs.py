"""Regressions for changes to data used by notebooks reached through scad.use()."""

from __future__ import annotations

import os
from pathlib import Path
from unittest.mock import patch

import pytest

pytest.importorskip("starlette")

from simplecadapi.editor.kernel import MarimoKernel
from simplecadapi.editor.server import WorkspaceState


_CHILD = '''# /// script
# [tool.simplecadapi]
# id = "box"
# inputs = ["lot.txt"]
# ///
import marimo
app = marimo.App()

with app.setup:
    import simplecadapi as scad
    import batch_module


@app.cell
def _():
    box = scad.make_part_rpart("box", scad.make_box_rsolid(4.0, 2.0, 2.0), name=batch_module.BATCH)
    return (box,)
'''

_PARENT = '''# /// script
# [tool.simplecadapi]
# id = "plate"
# ///
import marimo
app = marimo.App()

with app.setup:
    import simplecadapi as scad


@app.cell
def _():
    _box = scad.use("box.py")
    _base = scad.make_assembly_rassembly("plate")
    plate = scad.add_component_rassembly(_base, _box, "base", scad.identity_placement_rplacement())
    print("live", _box.name)
    return (plate,)
'''


def _assembly(root: Path) -> Path:
    (root / "lot.txt").write_text("1")
    (root / "batch_module.py").write_text(
        'from pathlib import Path\nBATCH = "A" + Path(__file__).with_name("lot.txt").read_text()\n'
    )
    (root / "box.py").write_text(_CHILD)
    parent = root / "plate.py"
    parent.write_text(_PARENT)
    return parent


def test_nested_input_and_parent_edit_reload_both_module_sets_but_not_siblings(tmp_path: Path) -> None:
    parent = _assembly(tmp_path)
    (tmp_path / "header.py").write_text("X = 1\n")
    (tmp_path / "other.py").write_text("BATCH = 'other'\n")
    (tmp_path / "sibling.py").write_text(
        _CHILD.replace('"box"', '"sibling"').replace("batch_module", "other").replace("lot.txt", "other.txt")
    )
    (tmp_path / "other.txt").write_text("4")
    (tmp_path / "top.py").write_text(
        _PARENT.replace('"plate"', '"top"')
        .replace("import simplecadapi", "import header\n    import simplecadapi")
        .replace('_box = scad.use("box.py")', '_box = scad.use("plate.py")\n    _extra = scad.use("sibling.py")')
    )
    state = WorkspaceState(tmp_path, tmp_path / "top.py")
    kernel = MarimoKernel(tmp_path / "top.py", server_port=17754)
    state.kernel = kernel
    state.cells = [{"id": "a", "code": 'scad.use("plate.py")'}]
    with (
        patch.object(state, "schedule_settle"),
        patch.object(kernel, "wait_idle", return_value=True),
        patch.object(kernel, "reload_modules", return_value={"success": True}) as reload,
        patch.object(kernel, "run_until_settled") as rerun,
    ):
        state._module_dirty.update([tmp_path / "header.py", tmp_path / "lot.txt"])
        state._propagate()
        assert set(reload.call_args.args[0]) == {"header", "batch_module"}
        reload.reset_mock()
        state._module_dirty.add(parent)
        state._propagate()
        reload.assert_not_called()
        rerun.assert_called_once_with(["a"])


def test_child_module_change_reloads_its_importers_only(tmp_path: Path) -> None:
    parent = _assembly(tmp_path)
    source = tmp_path / "imported_lot.py"
    source.write_text('BATCH = "A1"\n')
    (tmp_path / "batch_module.py").write_text("from imported_lot import BATCH\n")
    (tmp_path / "unrelated.py").write_text("X = 1\n")
    parent.write_text(_PARENT.replace("import simplecadapi", "import unrelated\n    import simplecadapi"))
    state = WorkspaceState(tmp_path, parent)
    deps = state._dependency_files(parent)
    assert deps.modules_to_reload({source}) == {"imported_lot", "batch_module"}
    assert deps.modules_to_reload({tmp_path / "box.py"}) is None


@pytest.mark.parametrize(("success", "idle"), [(False, True), (True, False)])
def test_incomplete_child_reload_cannot_stamp_an_old_build_with_new_inputs(
    tmp_path: Path, success: bool, idle: bool
) -> None:
    parent = _assembly(tmp_path)
    state = WorkspaceState(tmp_path, parent)
    kernel = MarimoKernel(parent, server_port=17754)
    state.kernel = kernel
    state.capture_run_inputs()
    assert state._run_inputs is not None
    previous = state._run_inputs["files"]
    lot = tmp_path / "lot.txt"
    lot.write_text("2")
    with (
        patch.object(state, "schedule_settle") as settle,
        patch.object(kernel, "wait_idle", return_value=idle) as wait,
        patch.object(kernel, "reload_modules", return_value={"success": success}) as reload,
    ):
        state._module_busy = True
        state._module_dirty.add(lot)
        state._propagate()
        assert state._run_inputs["files"] == previous
        settle.assert_not_called()
        reload.assert_called_once_with(["batch_module"])
        assert not state._module_busy
        assert state._module_dirty == {lot}

        # A later child source edit alone would normally take the use-cell-only path.
        wait.return_value = True
        reload.return_value = {"success": True}
        state._module_dirty.add(tmp_path / "box.py")
        state._propagate()
        assert reload.call_count == 2
        assert not state._module_dirty
        assert state._run_inputs["files"] != previous
        settle.assert_called_once_with()


def test_failed_cache_clear_stops_reload_before_rerunning_cells(tmp_path: Path) -> None:
    kernel = MarimoKernel(_assembly(tmp_path), server_port=17754)
    failure = {"success": False, "log": "cache clear failed"}
    with patch.object(kernel, "execute", side_effect=[failure, {"success": True}]) as execute:
        assert kernel.reload_modules(["batch_module"]) == failure
        execute.assert_called_once()


@pytest.mark.skipif(not os.environ.get("SCA_EDITOR_E2E"), reason="set SCA_EDITOR_E2E=1 to boot a marimo kernel")
@pytest.mark.parametrize("dependency", ["lot.txt", "imported_lot.py"])
def test_use_reads_new_batch_when_only_a_child_dependency_changes(tmp_path: Path, dependency: str) -> None:
    parent = _assembly(tmp_path)
    changed = tmp_path / dependency
    if dependency == "imported_lot.py":
        changed.write_text('BATCH = "A1"\n')
        (tmp_path / "batch_module.py").write_text("from imported_lot import BATCH\n")
    state = WorkspaceState(tmp_path, parent)
    kernel = MarimoKernel(parent, server_port=17754)
    try:
        kernel.start()
        kernel.wait_instantiated()
        assert kernel.wait_idle()
        state.kernel = kernel
        state.cells = kernel.list_cells()
        assert state.cells[-1]["console"] == ["live A1\n"]

        changed.write_text('BATCH = "A2"\n' if dependency == "imported_lot.py" else "2")
        # Drive the watcher synchronously and inspect the actual part before any HTTP publication.
        with patch.object(state, "schedule_settle"):
            state._module_dirty.add(changed)
            state._propagate()
        assert kernel.list_cells()[-1]["console"] == ["live A2\n"]
    finally:
        kernel.stop()
