"""E-06: the two explode examples, checked against the models their notebooks really build.

``examples/explode_steps/pair.py`` and ``examples/u_link_motor_mount/u_link_motor_mount.py`` each have a plan beside
them (``<stem>.explode.json``).  Each notebook is run headless, its assembly compiled to the preview the viewer draws,
and the plan read from the repository the way the editor reads it (:func:`plan_for_model`), so a plan that drifts away
from its model (a renamed component, a wrong assembly id, an offset over the bound) fails here.
"""

from __future__ import annotations

import math
import sys
from collections.abc import Iterator
from pathlib import Path

import pytest

from simplecadapi.editor.explode_sidecar import (
    part_bounds_gltf,
    plan_for_model,
    sidecar_name,
)
from simplecadapi.editor.preview_parts import parse_preview
from simplecadapi.runtime.runner import run_notebook
from simplecadapi.scene import preview as P

REPO = Path(__file__).resolve().parents[1]
PAIR = "examples/explode_steps/pair.py"
U_LINK = "examples/u_link_motor_mount/u_link_motor_mount.py"
# the examples' local modules: two notebooks of the repository share these names, so a run sets them aside
LOCAL_MODULES = ("common", "dimensions")


def _run(relative: str, value: str):
    """The assembly *value* of the notebook at *relative*, run headless without the cell cache."""
    directory = str((REPO / relative).parent)
    saved = {name: sys.modules.pop(name, None) for name in LOCAL_MODULES}
    inserted = directory not in sys.path
    if inserted:
        sys.path.insert(0, directory)
    try:
        return run_notebook(REPO / relative, cache=False, product=False).values[value]
    finally:
        if inserted and directory in sys.path:
            sys.path.remove(directory)
        for name, previous in saved.items():
            if previous is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = previous


class Model:
    """A notebook's assembly as the viewer gets it: nodes by component path, and each part's box."""

    def __init__(self, assembly) -> None:
        parsed = parse_preview(P.encode_preview(P.compile_preview(assembly)))
        self.nodes = parsed.nodes
        self.parts = parsed.parts
        self.by_path = {tuple(node["node_id"].split("/")[2:]): node for node in parsed.nodes}

    def bounds_of(self, key: str):
        return part_bounds_gltf(self.parts[key].meta, self.parts[key].data)

    def origin(self, path: tuple[str, ...]) -> list[float]:
        return list(self.by_path[path]["transform"]["origin"])

    def box_mm(self, path: tuple[str, ...], offset=(0.0, 0.0, 0.0)) -> tuple[list[float], list[float]]:
        """The leaf's box in assembly CAD mm (both examples place their leaves without rotation)."""
        node = self.by_path[path]
        transform = node["transform"]
        assert (transform["x_axis"], transform["y_axis"], transform["z_axis"]) == ([1, 0, 0], [0, 1, 0], [0, 0, 1])
        (x0, y0, z0), (x1, y1, z1) = self.bounds_of(node["part"])
        # glTF metres (x, y, z) -> CAD mm (x, -z, y)
        low = [x0 * 1000, -z1 * 1000, y0 * 1000]
        high = [x1 * 1000, -z0 * 1000, y1 * 1000]
        shift = [o + d for o, d in zip(transform["origin"], offset)]
        return [a + s for a, s in zip(low, shift)], [b + s for b, s in zip(high, shift)]

    def plan(self, relative: str):
        return plan_for_model(REPO, relative, self.nodes, self.bounds_of)


@pytest.fixture(scope="module")
def pair() -> Iterator[Model]:
    yield Model(_run(PAIR, "pair"))


@pytest.fixture(scope="module")
def u_link() -> Iterator[Model]:
    yield Model(_run(U_LINK, "u_link_motor_mount"))


def _close(a, b, tol=1e-6) -> bool:
    return all(math.isclose(x, y, abs_tol=tol) for x, y in zip(a, b, strict=True))


def test_each_plan_sits_beside_its_notebook() -> None:
    assert sidecar_name(PAIR) == "examples/explode_steps/pair.explode.json"
    assert sidecar_name(U_LINK) == "examples/u_link_motor_mount/u_link_motor_mount.explode.json"
    assert (REPO / sidecar_name(PAIR)).is_file() and (REPO / sidecar_name(U_LINK)).is_file()


def test_the_pair_is_two_placements_of_one_cube(pair: Model) -> None:
    assert sorted(pair.by_path) == [("base",), ("lid",)]
    assert pair.by_path[("base",)]["node_id"] == "node/pair/base"
    assert pair.origin(("base",)) == [0.0, 0.0, 0.0]
    assert pair.origin(("lid",)) == [3.0, 0.0, 0.0]
    # one shared geometry: moving the lid must not move the base drawn from the same part
    assert pair.by_path[("base",)]["part"] == pair.by_path[("lid",)]["part"]
    assert len(pair.parts) == 1


def test_the_pair_plan_moves_only_the_lid_20_mm_along_x(pair: Model) -> None:
    outcome = pair.plan(PAIR)
    assert outcome.status == "ready", outcome.error
    plan = outcome.plan
    assert plan.assembly_id == "pair"
    assert plan.leaves == (("lid",),)
    assert [step.id for step in plan.steps] == ["move-lid"]
    assert plan.offsets_at(0) == {("lid",): (0.0, 0.0, 0.0)}
    assert plan.offsets_at(1) == {("lid",): (20.0, 0.0, 0.0)}
    shown = [o + d for o, d in zip(pair.origin(("lid",)), plan.offsets_at(1)[("lid",)])]
    assert shown == [23.0, 0.0, 0.0]
    assert outcome.revision == pair.plan(PAIR).revision


def test_the_u_link_is_the_body_and_the_shell_in_place(u_link: Model) -> None:
    assert sorted(u_link.by_path) == [("body",), ("shell",)]
    assert u_link.by_path[("shell",)]["node_id"] == "node/u-link-motor-mount-assembly/shell"
    assert u_link.origin(("body",)) == [0.0, 0.0, 0.0]
    assert u_link.origin(("shell",)) == [0.0, 0.0, 0.0]


def test_the_u_link_plan_moves_only_the_shell_45_mm_away_from_the_split(u_link: Model) -> None:
    outcome = u_link.plan(U_LINK)
    assert outcome.status == "ready", outcome.error
    plan = outcome.plan
    assert plan.assembly_id == "u-link-motor-mount-assembly"
    assert plan.leaves == (("shell",),)
    assert [step.id for step in plan.steps] == ["reveal-body"]
    offset = plan.offsets_at(1)[("shell",)]
    assert offset == (0.0, -45.0, 0.0)

    body_low, body_high = u_link.box_mm(("body",))
    shell_low, shell_high = u_link.box_mm(("shell",))
    # assembled: the shell closes the body on the split plane y = 7.5 mm, and the body's bosses reach into it
    assert math.isclose(shell_high[1], 7.5, abs_tol=1e-3)
    assert shell_high[1] > body_low[1]
    # step 1: the whole shell is below the body, with a clear gap, so the body's underside is in view
    moved_low, moved_high = u_link.box_mm(("shell",), offset)
    assert _close(moved_low, [a + d for a, d in zip(shell_low, offset)])
    assert moved_high[1] < body_low[1] - 30.0
    # the move is a translation away from the split plane only: x and z of the shell do not change
    assert _close([moved_low[0], moved_low[2]], [shell_low[0], shell_low[2]])
    assert body_high[1] > body_low[1]
