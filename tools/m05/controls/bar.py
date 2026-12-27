# /// script
# requires-python = ">=3.10"
# dependencies = ["simplecadapi", "marimo"]
#
# [tool.simplecadapi]
# id = "bar"
# revision = "1.0.0"
# ///
"""M-05 · 目标长方体为 [0,10] × [0,3] × [0,4]，独立对照件位于 x < 0。"""

import marimo

app = marimo.App()

with app.setup:
    import simplecadapi as scad


@app.cell
def _():
    _a = scad.make_part_rpart("body", scad.make_box_rsolid(10, 3, 4, bottom_face_center=(5, 1.5, 0)))
    _b = scad.make_part_rpart("block", scad.make_box_rsolid(2, 3, 4, bottom_face_center=(1, 1.5, 0)))
    _asm = scad.make_assembly_rassembly("bar")
    _asm = scad.add_component_rassembly(_asm, _a, "target", scad.identity_placement_rplacement())
    bar = scad.add_component_rassembly(_asm, _b, "reference", scad.make_placement_rplacement((-4, 0, 0)))
    return (bar,)


if __name__ == "__main__":
    app.run()
