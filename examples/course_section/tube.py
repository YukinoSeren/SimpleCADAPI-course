# /// script
# requires-python = ">=3.10"
# dependencies = ["simplecadapi"]
#
# [tool.simplecadapi]
# kind = "part"
# id = "tube"
# revision = "1.0.0"
# ///
"""Hollow cylinder part for S-05 section acceptance (OD 40 mm, ID 24 mm, H 60 mm)."""

import marimo

app = marimo.App()

with app.setup:
    import simplecadapi as scad


@app.cell
def _():
    _outer = scad.make_cylinder_rsolid(radius=20.0, height=60.0)
    _inner = scad.make_cylinder_rsolid(radius=12.0, height=60.0)
    tube = scad.cut_rsolid_list(_outer, _inner)[0]
    return (tube,)


if __name__ == "__main__":
    app.run()
