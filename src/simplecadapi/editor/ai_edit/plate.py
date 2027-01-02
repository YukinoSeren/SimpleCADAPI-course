"""Trace a selected cylindrical wall and validate a one-scalar change."""
from __future__ import annotations

import ast
import difflib
from pathlib import Path

from . import acceptance
from .contract import digest
from .provenance.history import validate_history
from .provenance.scalar import derive
from .provenance.syntax import SourceError


def freeze(binding, pick, diameter_mm, *, model_version="", depth_mm=None, thickness_mm=None, offset_mm=None,
           new_bore=None, slot_width=None, rib_width=None, fillet=None):
    if sum(x is not None for x in (depth_mm, thickness_mm, offset_mm, new_bore, slot_width, rib_width, fillet)) > 1:
        raise ValueError("只允许一项明确的几何操作")
    if fillet is not None:
        from .geometry.fillet import freeze_fillet
        return freeze_fillet(binding, pick, diameter_mm, fillet, model_version)
    if rib_width is not None:
        from .geometry.rib import freeze_rib
        return freeze_rib(binding, pick, diameter_mm, rib_width, model_version)
    if new_bore is not None:
        from .geometry.drill import freeze_drill
        return freeze_drill(binding, pick, diameter_mm, new_bore, model_version)
    if slot_width is not None:
        from .geometry.slot import freeze_slot
        return freeze_slot(binding, pick, diameter_mm, slot_width, model_version)
    if offset_mm is not None:
        if depth_mm is not None or thickness_mm is not None:
            raise ValueError("孔位和其他尺寸需分开修改")
        from .geometry.move import freeze_move
        return freeze_move(binding, pick, diameter_mm, offset_mm, model_version)
    if thickness_mm is not None:
        if depth_mm is not None:
            raise ValueError("板厚和孔深需分开修改")
        from .geometry.thickness import freeze_thickness
        return freeze_thickness(binding, pick, diameter_mm, thickness_mm, model_version)
    if depth_mm is None:
        return acceptance.freeze(binding, pick, diameter_mm, model_version=model_version)
    from .geometry.depth import freeze_depth
    return freeze_depth(binding, pick, diameter_mm, depth_mm, model_version)


def _group_info(binding, target, diameter_mm):
    return dict(parameter=binding["overrideName"], originalMm=target["diameterMm"],
                valueMm=diameter_mm, shared=True, operation="setDiameter", unit="mm",
                parameterOriginalMm=target["diameterMm"] / 2, parameterValueMm=diameter_mm / 2,
                impact=[binding["parameterImpact"]["notice"], "只覆盖所选成员的半径"],
                preserve=["共享半径默认值", "其他孔", "孔深及孔位", "装配放置"])


def _derive(raw, path, binding, target, diameter, depth, thickness, offset, bore, slot, before, rib, rib_before,
            fillet=None):
    if any(x is not None for x in (bore, slot, rib, fillet)):
        if (any(x is not None for x in (depth, thickness, offset))
                or diameter != target["diameterMm"] or sum(x is not None for x in (bore,slot,rib,fillet)) != 1):
            raise ValueError("新增孔、筋厚、圆角和通槽宽度需单独指定")
        from .provenance.features import feature
        return feature(raw, path, binding["chain"], target, bore, slot, before, rib, rib_before, fillet)
    return derive(raw, path, binding["chain"], target, binding["tool"], diameter, depth, thickness, offset)


def plan(entry, target, diameter_mm, *, depth_mm=None, thickness_mm=None, offset_mm=None,
         new_bore=None, slot_width=None, slot_before=None, rib_width=None, rib_before=None, traced_run=None,
         fillet=None):
    """AppContainer only. Never infer the source from a file name, label or index."""
    from .provenance.trace import rebuild, proof, validate_target
    from .provenance.members import rewrite
    only_diameter = all(x is None for x in (depth_mm, thickness_mm, offset_mm, new_bore, slot_width, rib_width, fillet))
    if only_diameter:
        validate_target(target, diameter_mm)
    elif diameter_mm != target["diameterMm"]:
        raise SourceError("孔深修改必须保持直径不变")
    run = rebuild(Path(entry)) if traced_run is None else traced_run
    tool, b = proof(run, target)
    site = tool.sites[-1]
    module = site.module
    if module.enclosing(site.call, ast.ListComp):
        if not only_diameter:
            raise SourceError("共享孔组只允许修改单一成员直径，已暂停")
        level, equivalent, edited = rewrite(run, tool, diameter_mm / 2, b)
        b["sourceInfo"] = _group_info(b, target, diameter_mm)
    else:
        if sum(1 for t in run.tools if t.sites and t.sites[-1].call is site.call) != 1:
            raise SourceError("该构造调用作用于多个成员，尚不能证明可安全拆分")
        level = "L3" if new_bore is not None or fillet is not None else "L1"
        equivalent = module.raw.decode()
        edited, evidence = _derive(module.raw, module.relative, b, target, diameter_mm, depth_mm,
                                   thickness_mm, offset_mm, new_bore, slot_width, slot_before, rib_width, rib_before, fillet)
        b.update(evidence, radiusMm=diameter_mm / 2)
    b.update(path=module.relative, originalSha256=module.sha, level=level,
             equivalentSha256=digest(equivalent.encode()), candidateSha256=digest(edited.encode()))
    return dict(path=module.relative, originalSha256=module.sha, level=level,
                equivalent=equivalent, candidate=edited, binding=b)


def review(files, plan, target, diameter_mm, *, depth_mm=None, thickness_mm=None, offset_mm=None,
           new_bore=None, slot_width=None, slot_before=None, rib_width=None, rib_before=None, fillet=None):
    """Broker. Recreate the entire permitted patch from the immutable baseline."""
    if "failure" in plan:
        raise ValueError(plan["failure"])
    path = plan["path"]
    if path not in files or Path(path).name != path or not path.endswith(".py"):
        raise ValueError("来源路径不在工作区")
    raw = files[path]
    b = plan["binding"]
    level = "L3" if new_bore is not None or fillet is not None else "L1"
    if (b["path"] != path or b["level"] != level or plan["level"] != level
            or plan["equivalent"].encode() != raw
            or not digest(raw) == b["originalSha256"] == plan["originalSha256"] == b["equivalentSha256"]
            or any(not target.get(k) or b.get(k) != target[k]
                   for k in ("occurrenceKey", "definitionId", "definitionBindingKey"))
            or b["finishedDepthMm"] != target["depthMm"] or b["radiusMm"] * 2 != diameter_mm):
        raise ValueError("显式参数的基线、实例或成品要求不符")
    validate_history(b, target)
    edited, evidence = _derive(raw, path, b, target, diameter_mm, depth_mm, thickness_mm, offset_mm,
                               new_bore, slot_width, slot_before, rib_width, rib_before, fillet)
    if (edited != plan["candidate"] or digest(edited.encode()) != b["candidateSha256"]
            or digest({k: b[k] for k in evidence}) != digest(evidence)):
        raise ValueError("候选超出已授权的局部修改，或影响说明不符")
    old = raw.decode()
    patch = "".join(difflib.unified_diff(old.splitlines(True), edited.splitlines(True),
                                         fromfile=path, tofile=path, n=2))
    return path, patch
