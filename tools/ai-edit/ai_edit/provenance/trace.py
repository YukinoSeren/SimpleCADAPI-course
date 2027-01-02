"""Worker-only cold execution and tool -> Boolean -> native wall proof."""
from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
import math
import os
from pathlib import Path
import sys
from typing import Any
from unittest.mock import patch

import simplecadapi as scad
from simplecadapi import ref
from simplecadapi.runtime import runner
from simplecadapi.scene.preview import compile_preview
from simplecadapi.topology.element_ref import _node_of

from .syntax import Site, SourceError, locate, one

EPS = 1e-6


@dataclass
class Tool:
    shape: Any
    node: Any
    sites: list[Site]
    reason: str = ""


@dataclass
class Run:
    scene: Any
    tools: list[Tool]


@contextmanager
def cold_children():
    # Worker process is single use. Also disable the caches in nested scad.use().
    old = {k: os.environ.get(k) for k in ("SCA_JOBS", "SCA_NO_USE_MEMO")}
    os.environ.update(SCA_JOBS="1", SCA_NO_USE_MEMO="1")
    original = runner.run_notebook

    def cold(*args, **options):
        return original(*args, **dict(options, cache=False))

    try:
        with patch.object(runner, "run_notebook", cold):
            yield
    finally:
        for key, value in old.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value


def rebuild(entry: Path):
    """Execute only inside the caller's disposable, isolated project worker."""
    entry = entry.resolve(strict=True)
    modules, tools = {}, []
    make = scad.make_cylinder_rsolid

    def traced(*args, **kwargs):
        shape = make(*args, **kwargs)
        item = Tool(shape, _node_of(shape), [])
        try:
            item.sites = locate(entry.parent, sys._getframe(1), modules)
        except SourceError as exc:
            item.reason = str(exc)
        tools.append(item)
        return shape

    with cold_children(), patch.object(scad, "make_cylinder_rsolid", traced):
        executed = runner.run_notebook(entry, cache=False, saved=True)
    if any(c.status == "cached" for c in executed.cells):
        raise SourceError("重建错误地恢复了缓存")
    return Run(compile_preview(executed.product), tools)


def validate_target(target, diameter_mm):
    if not all(type(target.get(k)) is str and target[k] for k in ("occurrenceKey", "definitionId", "definitionBindingKey")):
        raise SourceError("缺少装配实例或定义")
    for key in ("entryMm", "bottomMm", "axis"):
        value = target.get(key)
        if not (isinstance(value, (list, tuple)) and len(value) == 3
                and all(type(x) in (int, float) and math.isfinite(x) for x in value)):
            raise SourceError(f"{key} 不是局部三维数值")
    for value in (target.get("depthMm"), target.get("diameterMm"), diameter_mm):
        if not (type(value) in (int, float) and math.isfinite(value) and value > 0):
            raise SourceError("孔尺寸必须为有限正数")
    axis = target["axis"]
    bottom = [p + s * target["depthMm"] for p, s in zip(target["entryMm"], axis)]
    if abs(math.hypot(*axis) - 1) > EPS or math.dist(bottom, target["bottomMm"]) > EPS:
        raise SourceError("入口、轴向、实测深度和孔底矛盾")
    if abs(diameter_mm - target["diameterMm"]) <= EPS:
        raise SourceError("请求未改变尺寸")


def matching_tool(node, target):
    p = node.params
    return (abs(p["radius"] * 2 - target["diameterMm"]) < EPS
            and math.dist(p["axis"], [-x for x in target["axis"]]) < EPS
            and math.dist(p["bottom_face_center"], target["bottomMm"]) < EPS
            and p["height"] >= target["depthMm"] - EPS)


def require_unique_wall(resolved):
    """The SDK permits merged entities. A single-bore plan cannot absorb another's material."""
    if resolved.version_changed:
        raise SourceError("孔壁命名版本发生变化，需要重新选择")
    if resolved.status == 'split':
        tokens = [str(c.entity.topo_id) for c in resolved.candidates]
        raise SourceError(f"孔壁发生分裂 (split)，请重选。候选 {tokens}")
    if resolved.status == 'merged':
        raise SourceError("孔壁已合并 (merged)，可能涉及未授权区域，请重新核对修改范围")
    if resolved.status == 'lost' and resolved.reason == 'deleted':
        raise SourceError("孔壁已删除 (deleted)，禁止自动迁移")
    if resolved.status == 'lost' and resolved.reason == 'no_history':
        raise SourceError("孔壁操作历史缺失 (no_history)，无法证明原位置，请重选")
    if resolved.status != 'ok':
        raise SourceError(f"孔壁历史 {resolved.status}，原因 {resolved.reason}，请重选")
    if not resolved.hops:
        raise SourceError("缺少单步布尔历史 (no_history)，请重选")
    return one(resolved.entities, "无法唯一确认成品孔壁")


def proof(run: Run, target):
    occurrence = one((o for o in run.scene.nodes if o.occurrence_key == target["occurrenceKey"]
                      and o.definition_id == target["definitionId"]), "实例与定义不匹配")
    uses = [o.occurrence_key for o in run.scene.nodes if o.definition_id == occurrence.definition_id]
    if len(uses) != 1:
        raise SourceError("同定义被多个实例使用，需先拆分定义并申请范围")
    # A read-only review is meshed from the canonical BRep, while a live kernel
    # meshes the original OCCT object. Derive the transported key from this very
    # occurrence; never accept another definition merely because its id matches.
    if target["definitionBindingKey"] != occurrence.definition_binding_key:
        from simplecadapi.artifacts.brep import write_brep_bytes, read_brep_solid
        from simplecadapi.scene.preview import preview_solid, definition_binding_key
        data = write_brep_bytes(occurrence.body)
        transported = read_brep_solid(data)
        mesh = preview_solid(transported)
        expected = definition_binding_key(occurrence.kind, (occurrence.definition_id,), mesh.key)
        if write_brep_bytes(transported) != data or target["definitionBindingKey"] != expected:
            raise SourceError("重建定义与点击绑定不一致")
    body = occurrence.body  # Never use the shared mesh key to choose a definition.
    cut = _node_of(body)
    if cut.op != "make_cut_rsolid":
        raise SourceError("当前仅支持可追溯的直接布尔切削")
    ids = [name for name, slot, role in cut.input_bindings if role == "tool" and slot == 0]
    relationship = one((node for node in cut.inputs if node.node_id in ids
                        and node.op == "make_cylinder_rsolid" and matching_tool(node, target)),
                       "同心同径且止面一致的工具来源无法唯一确定")
    if ids.count(relationship.node_id) != 1:
        raise SourceError("同一工具重复参与切削")
    tool = one((t for t in run.tools if t.node is relationship), "原生工具与本次调用不能对应")
    if not tool.sites:
        raise SourceError(tool.reason or "缺少本次调用栈")
    # Construct the reference in the complete cut graph so sibling cylinders
    # contribute to ambiguity detection and the anchor includes its digest.
    side = one((f for f in tool.shape._iter_faces() if f._geom_type() == "CYLINDER"),
               "工具的圆柱面数量异常")
    reference = ref.of(side, body, guard=False)
    resolved = reference.resolve(body)
    wall = require_unique_wall(resolved)
    hop = one(resolved.hops, "缺少单步布尔历史")
    if (hop.get("node_id") != cut.node_id or hop.get("untracked") or hop.get("merged")
            or [a["node_id"] for a in hop["from"]] != [relationship.node_id]):
        raise SourceError("布尔历史缺失或合并了其他来源")
    center = wall.get_center()
    midpoint = [(a + b) / 2 for a, b in zip(target["entryMm"], target["bottomMm"])]
    area = math.pi * target["diameterMm"] * target["depthMm"]
    if (wall._geom_type() != "CYLINDER"
            or abs(wall._geometry()["radius"] * 2 - target["diameterMm"]) > EPS
            or math.dist(midpoint, [center.x, center.y, center.z]) > EPS
            or abs(wall.get_area() - area) > EPS * max(area, 1)):
        raise SourceError("历史指向的成品孔壁与原生实测不符")
    params = relationship.params
    return tool, {
        "occurrenceKey": occurrence.occurrence_key, "definitionId": occurrence.definition_id,
        "definitionBindingKey": target["definitionBindingKey"], "runtimeDefinitionKey": occurrence.definition_binding_key, "uses": uses,
        "cut": cut.node_id, "role": "tool", "input": relationship.node_id,
        "graphId": cut.graph_id, "tool": params, "toolLengthMm": params["height"],
        "toolEndMm": [a + b * params["height"] for a, b in zip(params["bottom_face_center"], params["axis"])],
        "finishedDepthMm": target["depthMm"], "resolvedWall": wall.topo_id,
        "anchor": reference.to_dict(), "history": resolved.hops, "status": resolved.status,
        "chain": [site.evidence() for site in tool.sites],
    }
