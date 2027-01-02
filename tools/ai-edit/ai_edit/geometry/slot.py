"""One rectangular through slot with a fixed center and longitudinal axis."""
from __future__ import annotations

from dataclasses import dataclass
import json
import math

from ..acceptance import AcceptanceContract
from . import material as m
from .evidence import _bound_hole, _dimensions, _require
from .holes import _complete, inspect_shape, resolve_target
from .move import _limits
from .validation import _number, _valid_shape, snapshot

occ = m.occ


@dataclass(frozen=True)
class SlotContract(AcceptanceContract):
    slot_before: dict
    slot_after: dict
    adding: bool
    delta_solids: int = 2


def _rectangles(shape, z):
    for raw in _complete(shape, occ.TopAbs_FACE):
        face = occ.TopoDS.Face_s(raw)
        surface = occ.BRepAdaptor_Surface(face)
        if surface.GetType() != occ.GeomAbs_Plane:
            continue
        plane = surface.Plane()
        if (abs(plane.Location().Coord()[2]-z) > 1e-6
                or abs(abs(plane.Axis().Direction().Coord()[2])-1) > 1e-9):
            continue
        outer = occ.BRepTools.OuterWire_s(face)
        for wire in _complete(face, occ.TopAbs_WIRE):
            if wire.IsSame(outer):
                continue
            edges = _complete(wire, occ.TopAbs_EDGE)
            if len(edges) != 4:
                continue
            axes = []
            for edge in edges:
                curve = occ.BRepAdaptor_Curve(occ.TopoDS.Edge_s(edge))
                if curve.GetType() != occ.GeomAbs_Line:
                    break
                direction = curve.Line().Direction().Coord()
                for i in (0,1):
                    if abs(abs(direction[i])-1) <= 1e-9:
                        axes.append(i)
            if sorted(axes) != [0,0,1,1]:
                continue
            bounds = m._bounding_box(wire)
            yield dict(centerMm=bounds["center"][:2], lengthMm=bounds["size"][0],
                       widthMm=bounds["size"][1])


def _box(slot, margin=0):
    x, y = slot["centerMm"]
    length, width = slot["lengthMm"]+2*margin, slot["widthMm"]+2*margin
    p = occ.gp_Pnt(x-length/2, y-width/2, 0)
    return occ.BRepPrimAPI_MakeBox(p, length, width, slot["depthMm"]).Solid()


def _same(a, b):
    return (math.dist(a["centerMm"], b["centerMm"]) <= 1e-6
            and all(_number(a[k]) and abs(a[k]-b[k]) <= 1e-6 for k in ("lengthMm","widthMm")))


def _scan(shape, top):
    if (abs(m._bounding_box(shape)["min"][2]) > 1e-6 or abs(m._bounding_box(shape)["max"][2]-top) > 1e-6):
        raise ValueError("要求局部 Z=0 的底面和固定板顶")
    lows, highs = list(_rectangles(shape, 0)), list(_rectangles(shape, top))
    if len(lows) != 1 or len(highs) != 1 or not _same(lows[0], highs[0]):
        raise ValueError("未找到唯一的上下轮廓一致的矩形通槽")
    slot = dict(lows[0], depthMm=top, through=True)
    cutter = _box(slot)
    common = m._boolean(occ.BRepAlgoAPI_Common(), cutter, shape)
    void = dict(**m.describe(common), done=True, warningChannel=m.WARNINGS_VISIBLE)
    proof = dict(void=void)
    _, outside = m.cut(m.difference(_box(slot, m.LINEAR_MM), cutter), shape, proof, "wallGap")
    if not void["empty"] or not outside["empty"]:
        raise ValueError("通槽有堵塞、分段、倒角或侧面余量不足")
    return slot, proof


def check_slot(measured, before, after):
    for side, expected in (("slotBefore",before),("slotAfter",after)):
        slot, proof = measured[side], measured[side+"Proof"]
        _require(slot["through"] is True and _same(slot, expected)
                 and abs(slot["depthMm"]-expected["depthMm"]) <= 1e-6, "slot_profile")
        for key in ("void","wallGap"):
            _require(_valid_shape(proof[key], cut=True) and proof[key]["empty"], "through_slot")


def inspect_slot(first, second, measured, before, after):
    measured["slotBefore"], measured["slotBeforeProof"] = _scan(first, before["depthMm"])
    measured["slotAfter"], measured["slotAfterProof"] = _scan(second, before["depthMm"])
    check_slot(measured, before, after)


def _expected(slot, width):
    if (not all(_number(v) and v > m.LINEAR_MM for v in (slot["lengthMm"], slot["widthMm"],
                                                         slot["depthMm"], width))
            or max(width, slot["widthMm"])+m.LINEAR_MM >= slot["lengthMm"]
            or abs(width-slot["widthMm"]) <= m.LINEAR_MM or slot["through"] is not True):
        raise ValueError("仅支持沿 X 方向的独立长矩形槽，宽度须小于槽长且有明确变化")
    center = [*slot["centerMm"], slot["depthMm"]/2]
    amount = abs(width-slot["widthMm"])*slot["lengthMm"]*slot["depthMm"]
    return width < slot["widthMm"], center, amount


def freeze_slot(binding, pick, diameter, width, version):
    h = resolve_target(binding, pick)
    parts = snapshot(binding)
    part = parts[h["occurrenceKey"]]
    if len(parts) != 1 or not _number(diameter) or diameter != h["diameterMm"]:
        raise ValueError("仅支持通过选中的盲孔指定唯一单板，孔径必须保持不变")
    slot, original = _scan(part.shape, h["entryMm"][2])
    adding, center, volume = _expected(slot, width)
    desired = dict(slot, widthMm=width)
    first, second = _box(slot), _box(desired)
    proof = dict(original=original)
    large, small = (first,second) if adding else (second,first)
    region, delta = m.cut(large, small, proof, "strips")
    if (delta["solids"] != 2 or abs(delta["volumeMm3"]-volume) > m.INTEGRAL_MM3
            or math.dist(delta["centroidMm"],center) > 1e-6):
        raise ValueError("无法还原对称的两条侧壁改动区")
    if not adding:
        guard = m.difference(_box(desired, m.LINEAR_MM), first)
        _, invalid = m.cut(guard, part.shape, proof, "outsideStock")
        if not invalid["empty"]:
            raise ValueError("通槽拓宽后的边界超出板件或侵入其他结构")
    desc = dict(rule="one-rectangular-through-slot-1", modelVersion=version, unit="mm", target=h,
                diameterMm=diameter, depthMm=h["depthMm"], slotWidthMm=width,
                slotBefore=slot, slotAfter=desired, limits=_limits(), proof=proof,
                materialDirection="added" if adding else "removed", expectedVolumeMm3=volume,
                allowedRemoval="empty" if adding else "twoStrips",
                allowedAddition="twoStrips" if adding else "empty",
                parts={part.key:dict(definitionId=part.definition, matrix=part.matrix,
                                     measurements=inspect_shape(part.shape), protected=False)})
    return SlotContract(json.dumps(desc, allow_nan=False), (part,), region, diameter, volume,
                        slot, desired, adding)


def slot_contract(report):
    c = report["contract"]
    h, after = c["target"], report["targetAfter"]
    part = c["parts"][h["occurrenceKey"]]
    slot, desired = c["slotBefore"], c["slotAfter"]
    adding, center, volume = _expected(slot, c["slotWidthMm"])
    _require(c["rule"] == "one-rectangular-through-slot-1" and c["unit"] == "mm"
             and c["diameterMm"] == h["diameterMm"] and c["depthMm"] == h["depthMm"]
             and desired == dict(slot,widthMm=c["slotWidthMm"]) and c["limits"] == _limits()
             and c["materialDirection"] == ("added" if adding else "removed")
             and c["allowedRemoval"] == ("empty" if adding else "twoStrips")
             and c["allowedAddition"] == ("twoStrips" if adding else "empty")
             and len(c["parts"]) == 1 and abs(h["entryMm"][2]-slot["depthMm"]) <= 1e-6, "slot")
    for obj in (h, after):
        _bound_hole(obj, m.validated_matrix(part["matrix"]))
    _require(h["definitionId"] == after["definitionId"] == part["definitionId"]
             and after["occurrenceKey"] == h["occurrenceKey"]
             and after["bindingId"] == report["candidateBindingId"], "slot_identity")
    _dimensions([h], [after], None, None, "slot_anchor")
    strips = c["proof"]["strips"]
    _require(_valid_shape(strips,cut=True) and strips["solids"] == 2
             and abs(volume-c["expectedVolumeMm3"]) <= m.INTEGRAL_MM3
             and abs(volume-strips["volumeMm3"]) <= m.INTEGRAL_MM3
             and math.dist(center,strips["centroidMm"]) <= 1e-6, "strips")
    checks = list(c["proof"]["original"][k] for k in ("void","wallGap"))
    if not adding:
        checks.append(c["proof"]["outsideStock"])
    _require(all(_valid_shape(check,cut=True) and check["empty"] for check in checks), "slot_proof")
    return c["parts"], h, c["diameterMm"], (center, volume), dict(
        slot_change=(slot,desired), adding=adding, solids=2)
