"""Independent stop-face contract for one flat blind bore.

Extending removes one closed cylinder below the original floor. Shortening
adds the corresponding cylinder inside the original void. Both directions
must leave the opening, all other geometry and the assembly unchanged.
"""
from __future__ import annotations

from dataclasses import dataclass
import json
import math

import numpy as np

from ..acceptance import AcceptanceContract
from . import material as m
from .evidence import _require, _bound_hole, _dimensions
from .holes import inspect_shape, resolve_target
from .validation import snapshot, _number, _valid_shape


@dataclass(frozen=True)
class DepthContract(AcceptanceContract):
    depth_mm: float
    adding: bool


def _expected(h, depth):
    if (not _number(depth) or depth <= m.LINEAR_MM or depth > 1e5
            or abs(depth - h["depthMm"]) <= m.LINEAR_MM):
        raise ValueError("孔深须为明确的正数，且变化应超过 0.01 mm")
    a = h["depthMm"]
    unit = np.asarray(h["axis"])
    p = np.asarray(h["entryMm"])
    center = p + unit * ((a + depth) / 2)
    ideal = math.pi * h["diameterMm"] ** 2 / 4 * abs(depth - a)
    return depth < a, center, ideal


def _cylinder(h, offset, length):
    origin = np.asarray(h["entryMm"]) + np.asarray(h["axis"]) * offset
    frame = m.occ.gp_Ax2(m.occ.gp_Pnt(*origin), m.occ.gp_Dir(*h["axis"]))
    return m.occ.BRepPrimAPI_MakeCylinder(frame, h["diameterMm"] / 2, length).Solid()


def _allowed(adding):
    return dict(materialDirection="added" if adding else "removed",
                allowedRemoval="empty" if adding else "exactFloorCylinder",
                allowedAddition="exactFloorCylinder" if adding else "empty",
                limits=dict(dimensionMm=m.LINEAR_MM, volumeMm3=m.INTEGRAL_MM3,
                            emptyMm3=m.EMPTY_MM3, kernelMm=m.MAX_KERNEL_MM))


def freeze_depth(binding, pick, diameter, depth, version):
    h = resolve_target(binding, pick)
    if not _number(diameter) or diameter != h["diameterMm"]:
        raise ValueError("仅接受保留原孔径的孔深调整")
    adding, center, ideal = _expected(h, depth)
    parts = snapshot(binding)
    part = parts[h["occurrenceKey"]]
    if sum(p.definition == part.definition for p in parts.values()) != 1:
        raise ValueError("同一定义被多个实例使用，暂不支持只改其中一件")
    cylinder = _cylinder(h, min(depth, h["depthMm"]), abs(depth - h["depthMm"]))
    proof = dict(expectedCylinder=m.describe(cylinder, single=True))
    expected = proof["expectedCylinder"]
    if (abs(expected["volumeMm3"] - ideal) > m.INTEGRAL_MM3
            or math.dist(expected["centroidMm"], center) > 1e-6):
        raise ValueError("理论孔底改动区无法核实")
    if adding:
        # Prove the entire authorized addition lies inside a pre-existing void.
        common = m._boolean(m.occ.BRepAlgoAPI_Common(), cylinder, part.shape)
        proof["stockOverlap"] = dict(**m.describe(common), done=True, warningChannel=m.WARNINGS_VISIBLE)
        if not proof["stockOverlap"]["empty"]:
            raise ValueError("补回区域与原实体重叠")
    else:
        # Include a thin witness below the requested floor. Full containment
        # excludes hidden cavities and through drilling even at exact contact.
        guard = _cylinder(h, h["depthMm"], depth - h["depthMm"] + m.LINEAR_MM)
        _, outside = m.cut(guard, part.shape, proof, "guardOutsideStock")
        if not outside["empty"]:
            raise ValueError("孔底超出实体、余厚不足 0.01 mm 或侵入相邻结构，已停止")
    desc = dict(rule="one-flat-blind-depth-1", modelVersion=version, unit="mm",
                target=h, diameterMm=diameter, depthMm=depth, proof=proof, **_allowed(adding),
                expectedVolumeMm3=ideal,
                parts={key: dict(definitionId=p.definition, matrix=p.matrix,
                                 measurements=inspect_shape(p.shape), protected=key != part.key)
                       for key, p in parts.items()})
    return DepthContract(json.dumps(desc, allow_nan=False), tuple(parts.values()), cylinder,
                         diameter, ideal, depth, adding)


def depth_contract(report):
    contract = report["contract"]
    h = contract["target"]
    diameter, depth = contract["diameterMm"], contract["depthMm"]
    adding, center, ideal = _expected(h, depth)
    _require(h["blind"] is True and contract["unit"] == "mm" and _number(diameter)
             and diameter == h["diameterMm"]
             and all(contract[key] == value for key, value in _allowed(adding).items()), "depth_contract")
    part = contract["parts"][h["occurrenceKey"]]
    result = report["targetAfter"]
    matrix = m.validated_matrix(part["matrix"])
    for hole in (h, result):
        _bound_hole(hole, matrix)
    _require(result["occurrenceKey"] == h["occurrenceKey"]
             and result["definitionId"] == h["definitionId"] == part["definitionId"]
             and result["bindingId"] == report["candidateBindingId"], "depth_identity")
    _dimensions([h], [result], h, diameter, "depth_target", depth_mm=depth)
    point = np.asarray(h["entryMm"]) + np.asarray(h["axis"]) * depth
    _require(math.dist(result["bottomMm"], point) <= m.LINEAR_MM, "stop_face")
    proof = contract["proof"]
    cylinder = proof["expectedCylinder"]
    empty = proof["stockOverlap" if adding else "guardOutsideStock"]
    _require(_valid_shape(cylinder, cut=False)
             and abs(cylinder["volumeMm3"] - ideal) <= m.INTEGRAL_MM3
             and abs(contract["expectedVolumeMm3"] - ideal) <= m.INTEGRAL_MM3
             and math.dist(cylinder["centroidMm"], center) <= 1e-6
             and _valid_shape(empty, cut=True) and empty["empty"], "stop_volume")
    return contract["parts"], h, diameter, (center, ideal), dict(depth_mm=depth, adding=adding)
