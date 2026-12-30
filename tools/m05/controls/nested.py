# /// script
# requires-python = ">=3.10"
# dependencies = ["simplecadapi", "marimo"]
#
# [tool.simplecadapi]
# id = "nested"
# revision = "1.0.0"
# ///
"""M-05 · 父装配绕 Z 旋转 90°，子件局部 −Y 映到装配 +X。"""

import marimo

app = marimo.App()

with app.setup:
    import simplecadapi as scad


@app.cell
def _():
    _cube = scad.make_part_rpart("cube", scad.make_box_rsolid(10, 10, 10))
    _sub = scad.make_assembly_rassembly("pair")
    _sub = scad.add_component_rassembly(_sub, _cube, "base", scad.identity_placement_rplacement())
    _sub = scad.add_component_rassembly(_sub, _cube, "lid", scad.make_placement_rplacement((0, -30, 0)))
    _placement = scad.make_placement_rplacement((0, 0, 0), x_axis=(0, 1, 0), y_axis=(-1, 0, 0))
    nested = scad.add_component_rassembly(scad.make_assembly_rassembly("nested"), _sub, "turn", _placement)
    return (nested,)


if __name__ == "__main__":
    app.run()
