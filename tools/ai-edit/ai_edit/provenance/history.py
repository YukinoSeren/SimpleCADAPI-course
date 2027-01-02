"""Broker checks for the supported direct cylinder-to-finished-wall history."""
from __future__ import annotations

import math
import re


def _require(ok):
    if not ok:
        raise ValueError("布尔来源、工具或成品孔壁与冻结目标不一致")


def _one(rows):
    _require(isinstance(rows, list) and len(rows) == 1 and isinstance(rows[0], dict))
    return rows[0]


def _face(rows, graph, node):
    item = _one(rows)
    _require(item["graph_id"] == graph and item["node_id"] == node
             and type(item["output_slot"]) is int and item["output_slot"] == 0
             and item["kind"] == "FACE" and re.fullmatch(r"face_face_[0-9]+", item["topo_id"]))
    return item["topo_id"]


def _number(value):
    _require(type(value) in (int, float) and math.isfinite(value))
    return value


def _vector(values):
    _require(isinstance(values, (list, tuple)) and len(values) == 3)
    return [_number(v) for v in values]


def _check(b, target):
    graph, tool_id, cut, wall = b["graphId"], b["input"], b["cut"], b["resolvedWall"]
    _require(all(isinstance(s, str) and s for s in (graph, tool_id, cut, wall)) and tool_id != cut)
    _require(b["role"] == "tool" and b["status"] == "ok"
             and b["uses"] == [target["occurrenceKey"]] and wall == target["wallToken"])
    anchor = b["anchor"]
    _require(anchor["kind"] == "face" and anchor["op"] == "make_cylinder_rsolid"
             and anchor["role"] == "cylinder.side" and type(anchor["slot"]) is int
             and anchor["slot"] == 0 and isinstance(anchor["digest"], str) and anchor["digest"])
    hop = _one(b["history"])
    _require(hop["node_id"] == cut and hop["op"] == "make_cut_rsolid"
             and hop["event"] == "modified" and hop["derivation"] == "fragment"
             and hop["untracked"] is False and hop["merged"] is False)
    _face(hop["from"], graph, tool_id)
    _require(_face(hop["to"], graph, cut) == "face_" + wall)

    tool = b["tool"]
    start = _vector(tool["bottom_face_center"])
    axis = _vector(tool["axis"])
    height = _number(tool["height"])
    _require(abs(_number(tool["radius"]) * 2 - target["diameterMm"]) <= 1e-6
             and math.dist(start, target["bottomMm"]) <= 1e-6
             and math.dist(axis, [-d for d in target["axis"]]) <= 1e-6
             and height >= target["depthMm"] - 1e-6 and height == _number(b["toolLengthMm"])
             and math.dist(_vector(b["toolEndMm"]), [p + d * height for p, d in zip(start, axis)]) <= 1e-6)


def validate_history(binding, target):
    try:
        _check(binding, target)
    except (KeyError, IndexError, TypeError, AttributeError, OverflowError) as exc:
        raise ValueError("无法核实完整的单步布尔来源") from exc
