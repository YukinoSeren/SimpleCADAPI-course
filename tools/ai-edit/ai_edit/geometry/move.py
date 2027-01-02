"""One-axis move of a complete vertical blind bore, with exact opposing deltas."""
from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass
import json
import math
import numpy as np

from ..acceptance import AcceptanceContract
from . import material as m
from .depth import _cylinder
from .evidence import _bound_hole, _dimensions, _require
from .holes import inspect_shape, resolve_target
from .validation import _number, _valid_shape, at_entry, snapshot


@dataclass(frozen=True)
class MoveContract(AcceptanceContract):
    offset_mm: tuple
    fill: object

    @property
    def target_after_location(self):
        return moved_segments([self.target], self.target, self.offset_mm)[0]


def moved_segments(rows, h, offset):
    moved = deepcopy(rows)
    targets = [row for row in moved if at_entry(row, h)]
    if len(targets) != 1:
        raise ValueError("无法唯一识别要移动的原孔")
    for key in ("entryMm", "bottomMm", "startMm", "endMm"):
        for idx, value in enumerate(offset):
            targets[0][key][idx] += value
    return moved


def _expected(h, offset):
    if (type(offset) is not list or len(offset) != 2 or not all(map(_number, offset))
            or sum(value != 0 for value in offset) != 1 or math.dist(h["axis"], [0,0,-1]) > 1e-7):
        raise ValueError("仅支持沿局部 X 或 Y 单一方向移动竖直盲孔")
    s = math.hypot(*offset)
    d = h["diameterMm"]
    if not m.LINEAR_MM < s < 1e5 or abs(s-d) <= m.LINEAR_MM:
        raise ValueError("移动量太小、过大或导致新旧圆柱外切，暂不支持")
    r = d/2
    area = math.pi*r*r
    lens = 0 if s > d else 2*r*r*math.acos(s/d) - s/2*math.sqrt(d*d-s*s)
    section = area - lens
    if section <= 0:
        raise ValueError("移动影响范围不明确")
    # Each old/new-only crescent is a cylinder minus the symmetric overlap.
    p = (np.asarray(h["entryMm"]) + h["bottomMm"])/2
    delta = np.array([*offset, 0])
    correction = delta * (lens/(2*section))
    return (p + delta + correction, p - correction, section*h["depthMm"])


def _limits():
    return dict(dimensionMm=m.LINEAR_MM, volumeMm3=m.INTEGRAL_MM3,
                emptyMm3=m.EMPTY_MM3, kernelMm=m.MAX_KERNEL_MM)


def freeze_move(binding, pick, diameter, offset, version):
    h = resolve_target(binding, pick)
    if not _number(diameter) or diameter != h["diameterMm"]:
        raise ValueError("孔位调整必须保持孔径不变")
    removed_center, added_center, ideal = _expected(h, offset)
    parts = snapshot(binding)
    part = parts[h["occurrenceKey"]]
    if len(parts) != 1:
        raise ValueError("移动孔位目前只支持独立单件，未核对其他零件的配合关系")
    dest = moved_segments([h], h, offset)[0]
    a = _cylinder(h, 0, h["depthMm"])
    b = _cylinder(dest, 0, h["depthMm"])
    proof = {}
    removal, removed = m.cut(b, a, proof, "expectedRemoval")
    fill, added = m.cut(a, b, proof, "expectedFill")
    for row, center in ((removed, removed_center), (added, added_center)):
        if (row["solids"] != 1 or abs(row["volumeMm3"] - ideal) > m.INTEGRAL_MM3
                or math.dist(row["centroidMm"], center) > m.LINEAR_MM):
            raise ValueError("移孔要求与理论差体不一致")
    # The entire new bore plus a thin radial and axial clearance must be
    # within the original stock, except for the void of the old bore.
    guard = _cylinder(dict(dest, diameterMm=diameter+2*m.LINEAR_MM), 0, h["depthMm"]+m.LINEAR_MM)
    protected = m.difference(guard, a)
    m.describe(protected)
    _, outside = m.cut(protected, part.shape, proof, "outsideStock")
    common = m._boolean(m.occ.BRepAlgoAPI_Common(), fill, part.shape)
    proof["fillOverlap"] = dict(**m.describe(common), done=True, warningChannel=m.WARNINGS_VISIBLE)
    if not outside["empty"] or not proof["fillOverlap"]["empty"]:
        raise ValueError("移孔超出板边、壁厚过小或与其他孔槽相交，已停止")
    if not m.clearance(part.shape, dest["entryMm"], dest["axis"], diameter/2):
        raise ValueError("新入口被遮挡，无法保证加工面不变")
    desc = dict(rule="move-one-flat-blind-bore-1", modelVersion=version, unit="mm", target=h,
                diameterMm=diameter, depthMm=h["depthMm"], offsetMm=offset,
                expectedVolumeMm3=ideal, expectedAddedMm3=ideal, limits=_limits(),
                materialDirection="both", allowedRemoval="newMinusOld", allowedAddition="oldMinusNew",
                proof=proof, parts={part.key:dict(definitionId=part.definition, matrix=part.matrix,
                measurements=inspect_shape(part.shape), protected=False)})
    return MoveContract(json.dumps(desc, allow_nan=False), (part,), removal, diameter,
                        ideal, tuple(offset), fill)


def move_contract(report):
    c = report["contract"]
    h, after = c["target"], report["targetAfter"]
    offset = c["offsetMm"]
    remove, add, ideal = _expected(h, offset)
    _require(c["rule"] == "move-one-flat-blind-bore-1" and c["unit"] == "mm" and h["blind"]
             and c["diameterMm"] == h["diameterMm"] and c["depthMm"] == h["depthMm"]
             and c["materialDirection"] == "both" and c["allowedRemoval"] == "newMinusOld"
             and c["allowedAddition"] == "oldMinusNew" and c["limits"] == _limits()
             and len(c["parts"]) == 1, "move_contract")
    part = c["parts"][h["occurrenceKey"]]
    for obj in (h, after):
        _bound_hole(obj, m.validated_matrix(part["matrix"]))
    _require(after["definitionId"] == h["definitionId"] == part["definitionId"]
             and after["occurrenceKey"] == h["occurrenceKey"]
             and after["bindingId"] == report["candidateBindingId"], "move_identity")
    _dimensions(moved_segments([h], h, offset), [after], None, None, "move_end")
    for key, center, volume in (("expectedRemoval", remove, c["expectedVolumeMm3"]),
                                ("expectedFill", add, c["expectedAddedMm3"])):
        row = c["proof"][key]
        _require(_valid_shape(row, cut=True) and row["solids"] == 1
                 and abs(ideal - volume) <= m.INTEGRAL_MM3
                 and abs(row["volumeMm3"] - ideal) <= m.INTEGRAL_MM3
                 and math.dist(row["centroidMm"], center) <= m.LINEAR_MM, key)
    for key in ("outsideStock", "fillOverlap"):
        row = c["proof"][key]
        _require(_valid_shape(row, cut=True) and row["empty"], key)
    return c["parts"], h, c["diameterMm"], (remove, ideal), dict(offset=offset, fill=(add, ideal))
