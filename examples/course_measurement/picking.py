# /// script
# requires-python = ">=3.10"
# dependencies = ["simplecadapi", "marimo"]
#
# [tool.simplecadapi]
# id = "course-measurement-picking"
# revision = "1.0.0"
# ///
"""Fixed M-03 preview solids and a standalone surface for picking."""

import marimo

app = marimo.App()

with app.setup:
    from simplecadapi._cpp._native import _from_occt as wrap_shape
    from simplecadapi._cpp.occt.BRepAlgoAPI import BRepAlgoAPI_Cut
    from simplecadapi._cpp.occt.BRepBuilderAPI import BRepBuilderAPI_MakeFace
    from simplecadapi._cpp.occt.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder
    from simplecadapi._cpp.occt.gp import gp_Ax2, gp_Dir, gp_Pln, gp_Pnt
    from simplecadapi.inspect.brep.model import BRepModel


@app.cell
def _():
    _plate = BRepPrimAPI_MakeBox(gp_Pnt(-10, -10, 0), 20, 20, 8).Solid()
    for _radius, _start, _height in [(4.7, -1, 10), (5, 6, 3), (4.9, -1, 3)]:
        _axis = gp_Ax2(gp_Pnt(0, 0, _start), gp_Dir(0, 0, 1))
        _tool = BRepPrimAPI_MakeCylinder(_axis, _radius, _height).Solid()
        _cut = BRepAlgoAPI_Cut(_plate, _tool)
        if not _cut.IsDone():
            raise RuntimeError("Could not build the stepped bore")
        _plate = _cut.Shape()
    (_body,) = BRepModel.from_shape(_plate).bodies
    stepped_bore = wrap_shape(_body)
    cube = wrap_shape(BRepPrimAPI_MakeBox(gp_Pnt(-42, -10, 0), 20, 20, 20).Solid())
    _plane = gp_Pln(gp_Pnt(20, 0, 8), gp_Dir(0, 0, 1))
    standalone_surface = wrap_shape(BRepBuilderAPI_MakeFace(_plane, 0, 16, -8, 8).Face())
    return cube, standalone_surface, stepped_bore


if __name__ == "__main__":
    app.run()
