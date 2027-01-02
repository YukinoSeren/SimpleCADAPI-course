"""Thickness from a fixed datum and its complete face, including all inner wires.

Recreate the original prism and blind cuts solely from measured BReps. Require
zero residual both ways before allowing a height change. A raised pad, partial
slot, hidden void or another offset feature fails this equivalence check.
"""
from __future__ import annotations

from dataclasses import dataclass
from copy import deepcopy
import math
import json

from ..acceptance import AcceptanceContract
from . import material as m
from .evidence import _bound_hole, _require, _dimensions
from .holes import inspect_shape, resolve_target, _complete
from .validation import _number, _point, _valid_shape, snapshot, compare_material, material_passes

occ = m.occ
RULE = "fixed-datum-prismatic-plate-1"


@dataclass(frozen=True)
class ThicknessContract(AcceptanceContract):
    adding: bool
    delta_mm: float
    delta_solids: int

    @property
    def target_after_location(self):
        return shift_segments([self.target], self.delta_mm)[0]


def shift_segments(rows, dz):
    moved = deepcopy(rows)
    for row in moved:
        if row["blind"]:
            for key in ("entryMm", "bottomMm", "startMm", "endMm"):
                row[key][2] += dz
        else:
            high = max((row["startMm"], row["endMm"]), key=lambda p:p[2])
            high[2] += dz
            row["depthMm"] += dz
    return moved


def _profile(shape):
    options = []
    for face in _complete(shape, occ.TopAbs_FACE):
        face = occ.TopoDS.Face_s(face)
        surface = occ.BRepAdaptor_Surface(face)
        if surface.GetType() != occ.GeomAbs_Plane:
            continue
        plane = surface.Plane()
        normal = plane.Axis().Direction().Coord()[2]
        if abs(abs(normal)-1) < 1e-9 and abs(plane.Location().Coord()[2]) < 1e-7:
            orient = occ.TopAbs_Orientation
            options.append(face.Oriented(orient.TopAbs_FORWARD if normal > 0 else orient.TopAbs_REVERSED))
    if len(options) != 1:
        raise ValueError("需要局部 Z=0 的唯一完整平面作为板底")
    profile, = options
    area, center = m.measure_shape_mass_rtuple(profile, "area")
    if not math.isfinite(area) or area <= 0 or abs(center[2]) > 1e-7:
        raise ValueError("板底面积无法核实")
    return profile, dict(areaMm2=area, centroidMm=center.tolist(),
                         wires=len(_complete(profile, occ.TopAbs_WIRE)))


def _stock(profile, thickness, rows):
    make = occ.BRepPrimAPI_MakePrism(profile, occ.gp_Vec(0, 0, thickness), True, True)
    if not make.IsDone():
        raise ValueError("基准面拉伸失败")
    result = make.Shape()
    m.describe(result, single=True)
    for h in rows:
        if not h["blind"]:
            continue
        x, y, _ = h["entryMm"]
        frame = occ.gp_Ax2(occ.gp_Pnt(x, y, thickness - h["depthMm"]), occ.gp_Dir(0, 0, 1))
        tool = occ.BRepPrimAPI_MakeCylinder(frame, h["diameterMm"]/2, h["depthMm"]+1).Solid()
        result = m.difference(result, tool)
        m.describe(result, single=True)
    return result


def _expected(rows, profile, base, thickness):
    if not (_number(thickness) and _number(base) and 0 < base < 1e5 and 0 < thickness < 1e5
            and abs(thickness-base) > m.LINEAR_MM):
        raise ValueError("板厚必须为正数，且变化超过 0.01 mm")
    area, center = profile["areaMm2"], profile["centroidMm"]
    _require(_number(area) and area > 0 and _point(center) and abs(center[2]) < 1e-7
             and type(profile["wires"]) is int and profile["wires"] > 0, "profile")
    void = 0.0
    for h in rows:
        if h["blind"]:
            if (math.dist(h["axis"], [0, 0, -1]) > 1e-7 or abs(h["entryMm"][2] - base) > 1e-6
                    or min(thickness, base) - h["depthMm"] <= m.LINEAR_MM):
                raise ValueError("仅支持板顶平底盲孔，需保留原孔深和完整孔底")
            void += math.pi * h["diameterMm"]**2 * h["depthMm"] / 4
        else:
            a, b = sorted((h["startMm"], h["endMm"]), key=lambda p:p[2])
            if abs(a[2]) > 1e-6 or abs(b[2]-base) > 1e-6 or math.dist(a[:2], b[:2]) > 1e-6:
                raise ValueError("存在非垂直贯通的孔段，暂停修改")
    # The translated blind voids contribute zero net volume but shift the
    # first moment by the combined void volume multiplied by the shift.
    return [center[0], center[1], (base + thickness) / 2 - void / area], abs(thickness-base)*area


def _direction(adding):
    return dict(allowedRemoval="empty" if adding else "profileDelta",
                allowedAddition="profileDelta" if adding else "empty",
                materialDirection="added" if adding else "removed",
                limits=dict(dimensionMm=m.LINEAR_MM, volumeMm3=m.INTEGRAL_MM3,
                            emptyMm3=m.EMPTY_MM3, kernelMm=m.MAX_KERNEL_MM))


def freeze_thickness(binding, pick, diameter, thickness, version):
    target = resolve_target(binding, pick)
    parts = snapshot(binding)
    part = parts[target["occurrenceKey"]]
    if len(parts) != 1 or not _number(diameter) or target["diameterMm"] != diameter:
        raise ValueError("仅支持独立单板，孔径必须保持不变")
    base = target["entryMm"][2]
    rows = inspect_shape(part.shape)
    profile, info = _profile(part.shape)
    center, volume = _expected(rows, info, base, thickness)
    adding = thickness > base
    proof = dict(profile=info, baseEquivalence={})
    violations = []
    compare_material(part.shape, _stock(profile, base, rows), None, proof["baseEquivalence"],
                     violations, "plate-baseline")
    if violations:
        raise ValueError("基线并非等截面板和独立盲孔，无法证明板厚可安全修改")
    desired = _stock(profile, thickness, rows)
    larger, smaller = (desired, part.shape) if adding else (part.shape, desired)
    region, delta = m.cut(larger, smaller, proof, "profileDelta")
    _, inverse = m.cut(smaller, larger, proof, "unexpectedDelta")
    if (not inverse["empty"] or not delta["solids"] or abs(delta["volumeMm3"]-volume) > m.INTEGRAL_MM3
            or math.dist(delta["centroidMm"], center) > m.LINEAR_MM):
        raise ValueError("板厚理论改动区与基准面不一致")
    desc = dict(rule=RULE, modelVersion=version, unit="mm", target=target,
                diameterMm=diameter, depthMm=target["depthMm"], thicknessMm=thickness,
                baseThicknessMm=base, datumZMm=0, proof=proof, expectedVolumeMm3=volume,
                parts={part.key:dict(definitionId=part.definition, matrix=part.matrix,
                                     measurements=rows, protected=False)}, **_direction(adding))
    return ThicknessContract(json.dumps(desc, allow_nan=False), (part,), region, diameter, volume,
                             adding, thickness-base, delta["solids"])


def thickness_contract(report):
    c = report["contract"]
    h, after = c["target"], report["targetAfter"]
    base, thickness = c["baseThicknessMm"], c["thicknessMm"]
    part = c["parts"][h["occurrenceKey"]]
    rows = part["measurements"]
    proof = c["proof"]
    center, volume = _expected(rows, proof["profile"], base, thickness)
    adding = thickness > base
    _require(c["rule"] == RULE and len(c["parts"]) == 1 and c["datumZMm"] == 0
             and h["blind"] and h["entryMm"][2] == base and c["unit"] == "mm"
             and c["diameterMm"] == h["diameterMm"] and c["depthMm"] == h["depthMm"]
             and all(c[k] == v for k,v in _direction(adding).items()), "plate_contract")
    for hole in (h, after):
        _bound_hole(hole, m.validated_matrix(part["matrix"]))
    _require(after["definitionId"] == h["definitionId"] == part["definitionId"]
             and h["occurrenceKey"] == after["occurrenceKey"]
             and after["bindingId"] == report["candidateBindingId"], "plate_identity")
    _dimensions(shift_segments([h], thickness-base), [after], None, None, "plate_anchor")
    delta = proof["profileDelta"]
    _require(material_passes(proof["baseEquivalence"], None, "profile_prism")
             and _valid_shape(delta, cut=True) and delta["solids"] > 0
             and _valid_shape(proof["unexpectedDelta"], cut=True) and proof["unexpectedDelta"]["empty"]
             and abs(delta["volumeMm3"]-volume) <= m.INTEGRAL_MM3
             and math.dist(delta["centroidMm"], center) <= m.LINEAR_MM
             and abs(c["expectedVolumeMm3"]-volume) <= m.INTEGRAL_MM3, "profile_change")
    return c["parts"], h, c["diameterMm"], (center, volume), dict(
        adding=adding, shift_z=thickness-base, solids=delta["solids"])
