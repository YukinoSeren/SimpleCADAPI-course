"""Single, straight, rectangular rib on a plate. Freeze its actual center plane."""
from __future__ import annotations

from dataclasses import dataclass
import json
import math

from ..acceptance import AcceptanceContract
from . import material as m
from .evidence import _bound_hole, _dimensions, _require
from .holes import inspect_shape, resolve_target
from .move import _limits
from .validation import _number, _valid_shape, snapshot, compare_material, material_passes

occ = m.occ


@dataclass(frozen=True)
class RibContract(AcceptanceContract):
    rib_before: dict
    rib_after: dict
    adding: bool
    delta_solids: int = 2


def _box(rib, support=False):
    length = rib["lengthMm"]
    width = rib["widthMm"]
    x,y = rib["centerMm"]
    z = rib["baseZMm"]
    height = rib["heightMm"]
    if support:
        z -= m.LINEAR_MM
        height = m.LINEAR_MM
        length += 2*m.LINEAR_MM
        width += 2*m.LINEAR_MM
    return occ.BRepPrimAPI_MakeBox(occ.gp_Pnt(x-length/2, y-width/2,z), length,width,height).Solid()


def _scan(shape, top):
    bounds = m._bounding_box(shape)
    low, high = bounds["min"], bounds["max"]
    if not (low[2] < top < high[2]-m.LINEAR_MM):
        raise ValueError("所选孔所在板面上方没有可定位的单筋")
    below = occ.BRepPrimAPI_MakeBox(occ.gp_Pnt(low[0]-1,low[1]-1,low[2]-1),
                                    occ.gp_Pnt(high[0]+1,high[1]+1,top)).Solid()
    actual = m.difference(shape, below)
    if m.describe(actual)["solids"] != 1:
        raise ValueError("板顶结构不唯一，当前仅支持单根矩形筋")
    box = m._bounding_box(actual)
    length, width, height = box["size"]
    if abs(box["min"][2]-top)>1e-6 or width >= length:
        raise ValueError("仅支持沿 X 放置且连接板顶的矩形筋")
    rib = dict(centerMm=box["center"][:2], baseZMm=top,
               lengthMm=length, widthMm=width, heightMm=height)
    errors = []
    proof = dict(rectangle={})
    compare_material(actual,_box(rib),None,proof["rectangle"],errors,"rib-bounds")
    _, gap = m.cut(_box(rib,True), shape, proof, "supportGap")
    if errors or not gap["empty"]:
        raise ValueError("板顶结构不满足完整矩形筋或底部支承条件")
    return rib, proof


def _expected(rib, width):
    if (not all(_number(v) and v > m.LINEAR_MM for v in (rib["lengthMm"], rib["widthMm"],
                                                         rib["heightMm"], width))
            or max(width, rib["widthMm"])+m.LINEAR_MM >= rib["lengthMm"]
            or abs(width-rib["widthMm"]) <= m.LINEAR_MM):
        raise ValueError("筋厚必须是明确的正值并且小于筋长")
    amount = abs(width-rib["widthMm"]) * rib["heightMm"] * rib["lengthMm"]
    center = [*rib["centerMm"],rib["baseZMm"]+rib["heightMm"]/2]
    return width > rib["widthMm"], center, amount


def _proof(proof):
    _require(material_passes(proof["rectangle"],None,"rib_rectangle")
             and _valid_shape(proof["supportGap"],cut=True) and proof["supportGap"]["empty"],
             "rib_support")


def check_rib(measurements, first, second):
    for key, expected in (("ribBefore",first),("ribAfter",second)):
        row = measurements[key]
        _proof(measurements[key+"Proof"])
        _require(math.dist(row["centerMm"],expected["centerMm"]) <= 1e-6
                 and all(_number(row[k]) and abs(row[k]-expected[k]) <= 1e-6
                         for k in ("baseZMm","widthMm","heightMm","lengthMm")), "rib_dimensions")


def inspect_rib(a,b,measurements,first,second):
    measurements["ribBefore"],measurements["ribBeforeProof"] = _scan(a,first["baseZMm"])
    measurements["ribAfter"],measurements["ribAfterProof"] = _scan(b,first["baseZMm"])
    check_rib(measurements,first,second)


def freeze_rib(binding,pick,diameter,width,version):
    target = resolve_target(binding,pick)
    parts = snapshot(binding)
    part = parts[target["occurrenceKey"]]
    if len(parts)!=1 or not _number(diameter) or diameter!=target["diameterMm"]:
        raise ValueError("单筋调整只允许修改独立板件，定位孔必须保持不变")
    rib, original = _scan(part.shape, target["entryMm"][2])
    adding,center,volume = _expected(rib,width)
    desired = dict(rib,widthMm=width)
    proof = dict(original=original)
    _, gap = m.cut(_box(desired,True),part.shape,proof,"supportGap")
    if not gap["empty"]:
        raise ValueError("筋底超出板件或侵入孔槽")
    old,new = _box(rib),_box(desired)
    large,small = (new,old) if adding else (old,new)
    region,delta = m.cut(large,small,proof,"strips")
    if (delta["solids"]!=2 or abs(delta["volumeMm3"]-volume)>m.INTEGRAL_MM3
            or math.dist(center,delta["centroidMm"])>1e-6):
        raise ValueError("无法核实筋两侧的对称改动区")
    desc = dict(rule="one-centered-rib-1", modelVersion=version, unit="mm", target=target,
                diameterMm=diameter, depthMm=target["depthMm"], ribWidthMm=width,
                ribBefore=rib, ribAfter=desired, limits=_limits(), proof=proof,
                materialDirection="added" if adding else "removed", expectedVolumeMm3=volume,
                allowedRemoval="empty" if adding else "twoStrips",
                allowedAddition="twoStrips" if adding else "empty",
                parts={part.key:dict(definitionId=part.definition, matrix=part.matrix,
                                     measurements=inspect_shape(part.shape), protected=False)})
    return RibContract(json.dumps(desc,allow_nan=False),(part,),region,diameter,volume,rib,desired,adding)


def rib_contract(report):
    c = report["contract"]
    h, after = c["target"], report["targetAfter"]
    part = c["parts"][h["occurrenceKey"]]
    rib, desired = c["ribBefore"], c["ribAfter"]
    adding, center, volume = _expected(rib, c["ribWidthMm"])
    _require(c["rule"] == "one-centered-rib-1" and c["unit"] == "mm"
             and c["diameterMm"] == h["diameterMm"] and c["depthMm"] == h["depthMm"]
             and desired == dict(rib,widthMm=c["ribWidthMm"]) and c["limits"] == _limits()
             and c["materialDirection"] == ("added" if adding else "removed")
             and c["allowedRemoval"] == ("empty" if adding else "twoStrips")
             and c["allowedAddition"] == ("twoStrips" if adding else "empty")
             and len(c["parts"]) == 1 and abs(h["entryMm"][2]-rib["baseZMm"]) <= 1e-6, "rib")
    for obj in (h, after):
        _bound_hole(obj, m.validated_matrix(part["matrix"]))
    _require(h["definitionId"] == after["definitionId"] == part["definitionId"]
             and after["occurrenceKey"] == h["occurrenceKey"]
             and after["bindingId"] == report["candidateBindingId"], "rib_identity")
    _dimensions([h], [after], None, None, "rib_anchor")
    _proof(c["proof"]["original"])
    strips,gap = c["proof"]["strips"],c["proof"]["supportGap"]
    _require(_valid_shape(strips,cut=True) and strips["solids"] == 2
             and abs(volume-c["expectedVolumeMm3"]) <= m.INTEGRAL_MM3
             and abs(volume-strips["volumeMm3"]) <= m.INTEGRAL_MM3
             and math.dist(center,strips["centroidMm"]) <= 1e-6
             and _valid_shape(gap,cut=True) and gap["empty"], "rib_strips")
    return c["parts"], h, c["diameterMm"], (center,volume), dict(
        rib_change=(rib,desired), adding=adding, solids=2)
