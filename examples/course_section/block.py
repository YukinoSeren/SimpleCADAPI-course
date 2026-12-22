# /// script
# requires-python = ">=3.10"
# dependencies = ["simplecadapi"]
#
# [tool.simplecadapi]
# kind = "part"
# id = "block"
# revision = "1.0.0"
# ///
"""Reference 20 mm cube for S-05 single-target section acceptance."""

import marimo

app = marimo.App()

with app.setup:
    import simplecadapi as scad


@app.cell
def _():
    block = scad.make_box_rsolid(20.0, 20.0, 20.0)
    return (block,)


if __name__ == "__main__":
    app.run()
