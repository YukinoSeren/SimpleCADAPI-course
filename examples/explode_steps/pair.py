# /// script
# requires-python = ">=3.10"
# dependencies = ["simplecadapi"]
#
# [tool.simplecadapi]
# id = "pair"
# revision = "1.0.0"
# ///
"""pair: two placements of one 2 mm cube, the smallest assembly with an explode plan.

``base`` sits at the origin and ``lid`` at (3, 0, 0) mm, so the two cubes have a 1 mm gap.  Both use the same part,
so the viewer draws one shared geometry twice.  The plan beside this file (``pair.explode.json``) moves only ``lid``
20 mm along assembly +X.

Known limitation: the cube is made inline (``make_part_rpart``), so this notebook is opened on its own and is not reused
by another notebook through ``scad.use``.  The SDK's assembly projection needs every component to carry a part or
assembly definition, as parts taken from child notebooks do (``u_link_motor_mount.py``); ``scad.use("pair.py")`` raises
a ``TypeError``.

    sca edit examples/explode_steps/pair.py
"""

import marimo

app = marimo.App()


with app.setup:
    import simplecadapi as scad


@app.cell
def _():
    _cube = scad.make_part_rpart("cube", scad.make_box_rsolid(2, 2, 2))
    _pair = scad.make_assembly_rassembly("pair")
    _pair = scad.add_component_rassembly(
        _pair, _cube, "base", scad.identity_placement_rplacement()
    )
    pair = scad.add_component_rassembly(
        _pair, _cube, "lid", scad.make_placement_rplacement((3, 0, 0))
    )
    return (pair,)


if __name__ == "__main__":
    app.run()
