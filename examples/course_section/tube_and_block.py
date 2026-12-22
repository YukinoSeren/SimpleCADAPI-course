# /// script
# requires-python = ">=3.10"
# dependencies = ["simplecadapi"]
#
# [tool.simplecadapi]
# kind = "assembly"
# id = "tube_and_block"
# revision = "1.0.0"
# ///
"""S-05 interactive section acceptance assembly: hollow tube + untouched reference block.

Tube: OD 40 mm, ID 24 mm, height 60 mm placed at (10, 5, 0) mm.
Block: 20 x 20 x 20 mm cube placed at (60, 0, 0) mm.

    sca edit examples/course_section/tube_and_block.py
"""

import marimo

app = marimo.App()

with app.setup:
    import simplecadapi as scad


@app.cell
def _():
    tube = scad.use("tube.py")
    block = scad.use("block.py")
    return block, tube


@app.cell
def _(block, tube):
    _asm = scad.make_assembly_rassembly(assembly_id=scad.notebook_id(), name="Tube and block")
    _asm = scad.add_component_rassembly(
        _asm, tube, "tube_inst", scad.make_placement_rplacement((10.0, 5.0, 0.0)), name="Hollow tube"
    )
    tube_and_block = scad.add_component_rassembly(
        _asm, block, "block_inst", scad.make_placement_rplacement((60.0, 0.0, 0.0)), name="Reference block"
    )
    return (tube_and_block,)


if __name__ == "__main__":
    app.run()
