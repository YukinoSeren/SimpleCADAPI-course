"""Fixed CAD solids shared by M-01 tests and the example notebook."""

import math

from simplecadapi._cpp.occt.BRepAlgoAPI import BRepAlgoAPI_Cut
from simplecadapi._cpp.occt.BRepBuilderAPI import (
    BRepBuilderAPI_MakeEdge,
    BRepBuilderAPI_MakeFace,
    BRepBuilderAPI_MakeWire,
)
from simplecadapi._cpp.occt.BRepPrimAPI import (
    BRepPrimAPI_MakeBox,
    BRepPrimAPI_MakeCylinder,
    BRepPrimAPI_MakePrism,
)
from simplecadapi._cpp.occt.TopoDS import TopoDS_Shape
from simplecadapi._cpp.occt.gp import gp_Ax2, gp_Dir, gp_Pnt, gp_Vec


def box(
    origin: tuple[float, float, float], size: tuple[float, float, float]
) -> TopoDS_Shape:
    return BRepPrimAPI_MakeBox(gp_Pnt(*origin), *size).Solid()


def _plate(
    width: float, holes: tuple[tuple[float, float], ...]
) -> TopoDS_Shape:
    plate = box((-width / 2, -10, 0), (width, 20, 8))
    for x, radius in holes:
        axis = gp_Ax2(gp_Pnt(x, 0, -1), gp_Dir(0, 0, 1))
        cutter = BRepPrimAPI_MakeCylinder(axis, radius, 10).Solid()
        operation = BRepAlgoAPI_Cut(plate, cutter)
        if not operation.IsDone():
            raise RuntimeError("Could not construct the measurement plate")
        plate = operation.Shape()
    return plate


def _triangle_prism(
    points: tuple[tuple[float, float, float], ...]
) -> TopoDS_Shape:
    wire = BRepBuilderAPI_MakeWire()
    for first, second in zip(points, points[1:] + points[:1]):
        wire.Add(BRepBuilderAPI_MakeEdge(gp_Pnt(*first), gp_Pnt(*second)).Edge())
    face = BRepBuilderAPI_MakeFace(wire.Wire(), True).Face()
    return BRepPrimAPI_MakePrism(face, gp_Vec(0, 0, 1)).Shape()


def build_baselines() -> dict[str, TopoDS_Shape]:
    return {
        "cube": box((0, 0, 0), (20, 20, 20)),
        "quarter_cylinder": BRepPrimAPI_MakeCylinder(5, 8, math.pi / 2).Solid(),
        "hole_plate": _plate(20, ((0, 5),)),
        "two_hole_plate": _plate(32, ((-12, 1.35), (12, 1.35))),
        "left_block": box((0, 0, 0), (2, 2, 1)),
        "right_block": box((5, 0, 5), (2, 2, 1)),
        "distance_vertex": box((0, 0, 4), (1, 1, 1)),
        "distance_a": box((0, 0, 0), (10, 1, 1)),
        "distance_b": box((4, 3, 4), (4, 1, 1)),
        "distance_c": box((3, -2, 0), (1, 4, 1)),
        "distance_face": box((-10, -10, -1), (20, 20, 1)),
        "straight_prism": _triangle_prism(((0, 0, 0), (5, 0, 0), (0, -2, 0))),
        "angled_prism": _triangle_prism(((0, 0, 3), (-5, 5, 3), (-5, 1, 3))),
    }
