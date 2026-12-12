"""Native OCCT probes for decisions 10, 14, 17, 18 and 19."""
import math
import statistics
import time
from decimal import Decimal
from unittest.mock import patch

from simplecadapi._cpp.occt.BRepAlgoAPI import BRepAlgoAPI_Cut, BRepAlgoAPI_Section
from simplecadapi._cpp.occt.BRepBuilderAPI import (
    BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakeWire,
)
from simplecadapi._cpp.occt.BRepPrimAPI import (
    BRepPrimAPI_MakeCylinder, BRepPrimAPI_MakePrism, BRepPrimAPI_MakeSphere,
)
from simplecadapi._cpp.occt.TopAbs import TopAbs_EDGE, TopAbs_VERTEX
from simplecadapi._cpp.occt.TopExp import TopExp
from simplecadapi._cpp.occt.TopTools import TopTools_IndexedMapOfShape
from simplecadapi._cpp.occt.gp import gp_Ax2, gp_Dir, gp_Elips, gp_Pln, gp_Pnt, gp_Vec
from simplecadapi.inspect.brep import queries


def section(shape, z, samples=64):
    return queries.inspect_section_rdescriptor(shape, (0, 0, z), (0, 0, 1),
                                               samples_per_edge=samples)


def raw_count(shape, z, kind=TopAbs_EDGE):
    plane = gp_Pln(gp_Pnt(0, 0, z), gp_Dir(0, 0, 1))
    operation = BRepAlgoAPI_Section(shape, plane, False)
    operation.SetNonDestructive(True)
    operation.SetFuzzyValue(1e-7)
    operation.Build()
    assert operation.IsDone()
    edges = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(operation.Shape(), kind, edges)
    return edges.Extent()


def tube_probe():
    tube = BRepAlgoAPI_Cut(BRepPrimAPI_MakeCylinder(20, 60).Shape(),
                          BRepPrimAPI_MakeCylinder(12, 60).Shape()).Shape()
    for z, wanted in [(-5, 0), (30, 2), (65, 0)]:
        raw = raw_count(tube, z)
        result = section(tube, z)
        assert raw == result["edge_count"] == result["closed_contour_count"] == wanted
        print(f"tube z={z}: raw={raw} output={result['edge_count']} loops={wanted}")
    with patch.object(queries, "_sample_edge", return_value=[]):
        filtered = section(tube, 30)
    assert filtered["edge_count"] == 0 and raw_count(tube, 30) == 2
    print("substitute injection: z=30, raw=2, filtered descriptor edge_count=0")
    sphere = BRepPrimAPI_MakeSphere(20).Shape()
    tangent_edges = raw_count(sphere, 20)
    tangent_vertices = raw_count(sphere, 20, TopAbs_VERTEX)
    assert tangent_edges == 0 and tangent_vertices == 1
    print("sphere tangent z=20: raw edges=0, raw vertices=1; distinguish contact from no intersection")
    circle = max(section(tube, 30, 101)["edges"], key=lambda edge: edge["length_exact"])
    assert abs(circle["length_exact"] - math.tau * 20) <= 0.01
    print(f"outer length_exact={circle['length_exact']:.8f} mm")
    for samples in (64, 101):
        print(f"circle samples={samples}, sag={20 * (1-math.cos(math.pi/(samples-1))):.8f} mm")


def ellipse_probe():
    axis = gp_Ax2(gp_Pnt(0, 0, 0), gp_Dir(0, 0, 1))
    edge = BRepBuilderAPI_MakeEdge(gp_Elips(axis, 20, 10)).Edge()
    wire = BRepBuilderAPI_MakeWire(edge).Wire()
    face = BRepBuilderAPI_MakeFace(wire).Face()
    solid = BRepPrimAPI_MakePrism(face, gp_Vec(0, 0, 12)).Shape()
    for count in (16, 64, 101):
        lengths = []
        for _ in range(5):
            start = time.perf_counter()
            result = section(solid, 6, count)
            lengths.append((time.perf_counter() - start) * 1000)
        assert result["closed_contour_count"] == 1
        points = result["edges"][0]["samples_3d"]
        assert len(points) == count
        # Linear interpolation error <= max ||p''|| * h**2 / 8 for this parameterization.
        upper = 20 * (math.tau / (count - 1)) ** 2 / 8
        print(f"ellipse samples={count}, proven_upper={upper:.8f} mm, "
              f"section median={statistics.median(lengths):.2f} ms")


def scalar_probes():
    probes = [-0.0005, 0, 0.0005]
    assert [p >= 0 for p in probes] == [False, True, True]
    assert [-p >= 0 for p in probes] == [True, True, False]
    a, b = -0.5, 0.5
    retained = a + (b - a) * (a / (a - b))
    assert retained == 0 and abs(-0.1 - retained) <= 0.2 and abs(-0.3 - retained) > 0.2
    assert [offset > 1e-6 for offset in (0, 0.5e-6, 2e-6)] == [False, False, True]
    d = Decimal
    checks = [abs(d("8") - d(x)) <= d("0.10") for x in ("8", "7.8", "7.9", "8.1", "7.8999")]
    assert checks == [True, False, True, True, False]
    assert abs(d("2.70") - d("2.70")) <= d(".1") < abs(d("2.70") - d("2.50"))
    print("scalar checks: halfspace incl. flip; clipped candidate; depth threshold; signed QA")


def complexity_probe():
    from simplecadapi._cpp.occt.TopoDS import TopoDS_Builder, TopoDS_Compound
    builder = TopoDS_Builder()
    model = TopoDS_Compound()
    builder.MakeCompound(model)
    for index in range(48):
        axis = gp_Ax2(gp_Pnt(index * 50, 0, 0), gp_Dir(0, 0, 1))
        builder.Add(model, BRepPrimAPI_MakeCylinder(axis, 20, 60).Shape())
    for count in (16, 101):
        start = time.perf_counter()
        result = section(model, 30, count)
        elapsed = (time.perf_counter() - start) * 1000
        assert result["closed_contour_count"] == 48
        total = sum(len(edge["samples_3d"]) for edge in result["edges"])
        assert total == 48 * count
        print(f"48-cylinder compound: samples={total}, baseline elapsed={elapsed:.2f} ms")


if __name__ == "__main__":
    scalar_probes()
    tube_probe()
    ellipse_probe()
    complexity_probe()
