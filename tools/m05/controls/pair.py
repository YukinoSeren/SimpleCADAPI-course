# /// script
# requires-python = ">=3.10"
# dependencies = ["simplecadapi", "marimo"]
#
# [tool.simplecadapi]
# id = "pair"
# revision = "1.0.0"
# ///
"""M-05 · 同定义方块的对应顶点相距 30 mm。"""

import marimo

app = marimo.App()

with app.setup:
    import simplecadapi as scad


@app.cell
def _():
    _cube = scad.make_part_rpart("cube", scad.make_box_rsolid(10, 10, 10))
    _pair = scad.make_assembly_rassembly("pair")
    _pair = scad.add_component_rassembly(_pair, _cube, "base", scad.identity_placement_rplacement())
    pair = scad.add_component_rassembly(_pair, _cube, "lid", scad.make_placement_rplacement((30, 0, 0)))
    return (pair,)


if __name__ == "__main__":
    app.run()
