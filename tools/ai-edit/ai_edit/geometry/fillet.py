"""Exactly one full-height vertical fillet in a specified local quadrant."""
from __future__ import annotations

from dataclasses import dataclass
import json
import math

from ..acceptance import AcceptanceContract
from . import material as m
from .evidence import _bound_hole, _dimensions, _require
from .holes import _complete, inspect_shape, resolve_target
from .move import _limits
from .validation import snapshot, _number, _valid_shape, _point

occ=m.occ


@dataclass(frozen=True)
class FilletContract(AcceptanceContract):
    corner_geometry: dict


def _edge_count(shape, vertex, height):
    total = 0
    for edge in _complete(shape,occ.TopAbs_EDGE):
        curve=occ.BRepAdaptor_Curve(occ.TopoDS.Edge_s(edge))
        if curve.GetType()!=occ.GeomAbs_Line:
            continue
        a,b=sorted([curve.Value(u).Coord() for u in (curve.FirstParameter(),curve.LastParameter())],
                   key=lambda xyz:xyz[2])
        if math.dist(a,[*vertex,0])<=1e-6 and math.dist(b,[*vertex,height])<=1e-6:
            total+=1
    return total


def _measure(shape, vertex, center):
    rows=[]
    for raw in _complete(shape,occ.TopAbs_FACE):
        face=occ.TopoDS.Face_s(raw)
        surf=occ.BRepAdaptor_Surface(face)
        if surf.GetType()!=occ.GeomAbs_Cylinder:
            continue
        cyl=surf.Cylinder()
        normal=cyl.Axis().Direction().Coord()
        location=cyl.Location().Coord()
        if abs(abs(normal[2])-1)>1e-8 or math.dist(location[:2],center)>1e-6:
            continue
        z=sorted(location[2]+v*normal[2] for v in (surf.FirstVParameter(),surf.LastVParameter()))
        rows.append(dict(centerMm=list(location[:2]), radiusMm=cyl.Radius(), zMm=z,
                         angleRad=abs(surf.LastUParameter()-surf.FirstUParameter()),
                         areaMm2=m.measure_shape_mass_rtuple(face,"area")[0]))
    if len(rows)!=1:
        raise ValueError("指定角上没有完整且唯一的圆柱圆角面")
    return rows[0]


def _ideal(spec, size):
    if (type(spec) is not dict or set(spec)!={"radiusMm","corner"} or not _number(spec["radiusMm"])
            or type(spec["corner"]) is not list or len(spec["corner"])!=2
            or any(type(s) is not int or s not in (-1,1) for s in spec["corner"])
            or not _point(size) or min(size)<=0):
        raise ValueError("请明确局部 X、Y 的正负象限与圆角半径")
    r=spec["radiusMm"]
    if not m.LINEAR_MM<r<min(size[:2])/2-m.LINEAR_MM:
        raise ValueError("半径超出单边圆角支持范围")
    vertex=[a*s/2 for a,s in zip(size[:2],spec["corner"])]
    center=[v-s*r for v,s in zip(vertex,spec["corner"])]
    factor=(5/6-math.pi/4)/(1-math.pi/4)
    centroid=[v-s*r*factor for v,s in zip(vertex,spec["corner"])] + [size[2]/2]
    volume=size[2]*r*r*(1-math.pi/4)
    return dict(vertex=vertex,center=center,centroid=centroid,volume=volume,height=size[2],radius=r)


def check_fillet(measured, geom):
    row=measured["fillet"]
    r,h=geom["radius"],geom["height"]
    _require(row["beforeEdgeCount"]==1 and row["afterEdgeCount"]==0
             and math.dist(row["centerMm"],geom["center"]) <= 1e-6
             and math.dist(row["zMm"],[0,h])<=1e-6 and abs(row["radiusMm"]-r)<=1e-6
             and abs(row["angleRad"]-math.pi/2)<=1e-7
             and abs(row["areaMm2"]-math.pi*r*h/2)<=1e-6, "fillet_geometry")


def inspect_fillet(a,b,measured,geom):
    vertex,h=geom["vertex"],geom["height"]
    row=_measure(b,vertex,geom["center"])
    row.update(beforeEdgeCount=_edge_count(a,vertex,h),afterEdgeCount=_edge_count(b,vertex,h))
    measured["fillet"]=row
    check_fillet(measured,geom)


def freeze_fillet(binding,pick,diameter,spec,version):
    anchor=resolve_target(binding,pick)
    parts=snapshot(binding)
    part=parts[anchor["occurrenceKey"]]
    if len(parts)!=1 or not _number(diameter) or diameter!=anchor["diameterMm"]:
        raise ValueError("圆角仅支持单板并保留原孔")
    bounds=m._bounding_box(part.shape)
    size=bounds["size"]
    if (math.hypot(*bounds["center"][:2])>1e-6 or abs(bounds["min"][2])>1e-6
            or abs(bounds["max"][2]-anchor["entryMm"][2])>1e-6):
        raise ValueError("仅支持底面中心在局部原点的矩形板")
    g=_ideal(spec,size)
    vertex,center,h,r=g["vertex"],g["center"],g["height"],g["radius"]
    if _edge_count(part.shape,vertex,h)!=1:
        raise ValueError("所选象限不存在唯一完整直角竖边")
    def square(width):
        start=[v-width if s==1 else v for v,s in zip(vertex,spec["corner"])]
        return occ.BRepPrimAPI_MakeBox(occ.gp_Pnt(*start,0),width,width,h).Solid()
    # Construct the region mathematically from the baseline. No fillet kernel
    # operation or proposed object participates in this independent prediction.
    axis=occ.gp_Ax2(occ.gp_Pnt(*center,0),occ.gp_Dir(0,0,1))
    cylinder=occ.BRepPrimAPI_MakeCylinder(axis,r,h).Solid()
    proof={}
    _,outside=m.cut(square(r+m.LINEAR_MM),part.shape,proof,"outsideStock")
    if not outside["empty"]:
        raise ValueError("圆角接触相邻结构，已停止")
    removal,actual=m.cut(square(r),cylinder,proof,"corner")
    if (actual["solids"]!=1 or abs(actual["volumeMm3"]-g["volume"])>m.INTEGRAL_MM3
            or math.dist(actual["centroidMm"],g["centroid"])>m.LINEAR_MM):
        raise ValueError("单边圆角的理论差体无法核实")
    desc=dict(rule="one-vertical-corner-1", modelVersion=version, unit="mm", target=anchor,
              diameterMm=diameter, depthMm=anchor["depthMm"], fillet=spec, limits=_limits(),
              stockSizeMm=size, materialDirection="removed", expectedVolumeMm3=g["volume"],
              allowedRemoval="squareMinusQuadrant",allowedAddition="empty", proof=proof,
              parts={part.key:dict(definitionId=part.definition,matrix=part.matrix,
                                   measurements=inspect_shape(part.shape),protected=False)})
    return FilletContract(json.dumps(desc,allow_nan=False),(part,),removal,diameter,g["volume"],g)


def fillet_contract(report):
    c=report["contract"]
    h,after=c["target"],report["targetAfter"]
    part=c["parts"][h["occurrenceKey"]]
    g=_ideal(c["fillet"],c["stockSizeMm"])
    _require(c["rule"]=="one-vertical-corner-1" and len(c["parts"])==1 and c["unit"]=="mm"
             and c["diameterMm"]==h["diameterMm"] and c["depthMm"]==h["depthMm"]
             and c["limits"]==_limits() and c["materialDirection"]=="removed"
             and c["allowedRemoval"]=="squareMinusQuadrant" and c["allowedAddition"]=="empty"
             and abs(g["height"]-h["entryMm"][2])<=1e-6, "fillet_contract")
    for obj in (h,after):
        _bound_hole(obj,m.validated_matrix(part["matrix"]))
    _require(h["definitionId"]==after["definitionId"]==part["definitionId"]
             and after["occurrenceKey"]==h["occurrenceKey"]
             and after["bindingId"]==report["candidateBindingId"],"fillet_identity")
    _dimensions([h],[after],None,None,"fillet_anchor")
    corner,outside=c["proof"]["corner"],c["proof"]["outsideStock"]
    _require(_valid_shape(corner,cut=True) and corner["solids"]==1
             and _valid_shape(outside,cut=True) and outside["empty"]
             and abs(g["volume"]-c["expectedVolumeMm3"])<=m.INTEGRAL_MM3
             and abs(g["volume"]-corner["volumeMm3"])<=m.INTEGRAL_MM3
             and math.dist(g["centroid"],corner["centroidMm"])<=m.LINEAR_MM,"fillet_delta")
    return c["parts"],h,c["diameterMm"],(g["centroid"],g["volume"]),dict(fillet=g)
