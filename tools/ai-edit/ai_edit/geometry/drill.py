"""Derive one new vertical blind bore only from the picked baseline and intent."""
from __future__ import annotations

from dataclasses import dataclass
import json
import math

from ..acceptance import AcceptanceContract
from . import material as m
from .depth import _cylinder
from .evidence import _bound_hole, _dimensions, _require
from .holes import inspect_shape, resolve_target
from .move import _limits
from .validation import _number, _valid_shape, snapshot


@dataclass(frozen=True)
class DrillContract(AcceptanceContract):
    extra_hole: dict

    @property
    def target_after_location(self):
        return self.extra_hole


def _expected(anchor, spec):
    if (type(spec) is not dict or set(spec) != {"offsetMm","diameterMm","depthMm"}
            or not anchor["blind"] or math.dist(anchor["axis"], [0,0,-1]) > 1e-7):
        raise ValueError("需在顶面竖直盲孔处指定局部偏移、直径与孔深")
    offset, d, h = spec["offsetMm"], spec["diameterMm"], spec["depthMm"]
    if (type(offset) is not list or len(offset) != 2 or not all(map(_number,offset))
            or any(not _number(v) or not m.LINEAR_MM < v < 1e5 for v in (d, h))
            or not (anchor["diameterMm"]+d)/2+m.LINEAR_MM < math.hypot(*offset) < 1e5):
        raise ValueError("新孔尺寸无效、距基准孔过近或与其重叠")
    x, y, z = anchor["entryMm"]
    p = [x+offset[0], y+offset[1], z]
    q = [p[0], p[1], z-h]
    return dict(blind=True, axis=[0,0,-1], entryMm=p, bottomMm=q,
                startMm=q, endMm=p, diameterMm=d, depthMm=h, materialSide="outside",
                entryBoundary="inner", bottomBoundary="disk")


def _mass(h):
    p = list(h["entryMm"])
    p[2] -= h["depthMm"]/2
    return p, math.pi * h["diameterMm"]**2 * h["depthMm"]/4


def freeze_drill(binding, pick, diameter, spec, version):
    anchor = resolve_target(binding, pick)
    parts = snapshot(binding)
    if len(parts) != 1 or not _number(diameter) or diameter != anchor["diameterMm"]:
        raise ValueError("仅支持独立单板新增孔，且不能同时修改基准孔")
    part = parts[anchor["occurrenceKey"]]
    h = _expected(anchor, spec)
    center, volume = _mass(h)
    bound = m._bounding_box(part.shape)["max"][2]
    if abs(h["entryMm"][2]-bound) > 1e-6:
        raise ValueError("基准孔入口不是该零件的最高平面")
    removal = _cylinder(h, 0, h["depthMm"])
    proof = dict(topZMm=bound, cylinder=m.describe(removal, single=True))
    guard = _cylinder(dict(h, diameterMm=h["diameterMm"]+2*m.LINEAR_MM), 0, h["depthMm"]+m.LINEAR_MM)
    _, outside = m.cut(guard, part.shape, proof, "outsideStock")
    if not outside["empty"]:
        raise ValueError("新孔超出板面、余厚不足或侵入其他孔槽")
    before = inspect_shape(part.shape)
    desc = dict(rule="new-top-blind-bore-1", modelVersion=version, unit="mm", target=anchor,
                diameterMm=diameter, depthMm=anchor["depthMm"], newBore=spec, limits=_limits(),
                materialDirection="removed", expectedVolumeMm3=volume, proof=proof,
                allowedRemoval="exactCylinder", allowedAddition="empty",
                parts={part.key:dict(definitionId=part.definition, matrix=part.matrix,
                                     measurements=before, protected=False)})
    return DrillContract(json.dumps(desc, allow_nan=False), (part,), removal, diameter, volume, h)


def drill_contract(report):
    c = report["contract"]
    anchor, after = c["target"], report["targetAfter"]
    h = _expected(anchor, c["newBore"])
    center, volume = _mass(h)
    _require(c["rule"] == "new-top-blind-bore-1" and len(c["parts"]) == 1 and c["unit"] == "mm"
             and c["diameterMm"] == anchor["diameterMm"] and c["depthMm"] == anchor["depthMm"]
             and c["limits"] == _limits() and c["materialDirection"] == "removed"
             and c["allowedRemoval"] == "exactCylinder" and c["allowedAddition"] == "empty", "drill")
    part = c["parts"][anchor["occurrenceKey"]]
    for obj in (anchor, after):
        _bound_hole(obj, m.validated_matrix(part["matrix"]))
    _require(anchor["definitionId"] == after["definitionId"] == part["definitionId"]
             and anchor["occurrenceKey"] == after["occurrenceKey"]
             and after["bindingId"] == report["candidateBindingId"], "new_bore_identity")
    _dimensions([h], [after], None, None, "new_bore_location")
    cylinder, empty = c["proof"]["cylinder"], c["proof"]["outsideStock"]
    _require(abs(c["proof"]["topZMm"]-h["entryMm"][2]) <= 1e-6
             and _valid_shape(cylinder, cut=False) and _valid_shape(empty, cut=True) and empty["empty"]
             and abs(cylinder["volumeMm3"]-volume) <= m.INTEGRAL_MM3
             and abs(c["expectedVolumeMm3"]-volume) <= m.INTEGRAL_MM3
             and math.dist(cylinder["centroidMm"], center) <= 1e-6, "drill_region")
    return c["parts"], anchor, c["diameterMm"], (center, volume), dict(extra_hole=h)
