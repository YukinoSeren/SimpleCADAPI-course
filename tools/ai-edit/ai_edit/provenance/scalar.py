"""A deliberately small grammar for editable scalar dimensions.

The worker binds a concrete traced call. The broker starts over from the
immutable file, locates that call independently and derives the exact permitted
UTF-8 byte change. No evaluation or compilation of model code on the host.
"""
from __future__ import annotations

import ast
from dataclasses import dataclass
import math

from ..contract import digest
from ..plan_guard import _Source
from .syntax import SourceError, one


@dataclass(frozen=True)
class Scalar:
    name: str
    origin: ast.expr
    readers: list[ast.Name]
    factor: float
    kind: str


def _check(ok, reason="不支持的数值表达式或来源不唯一"):
    if not ok:
        raise SourceError(reason)


def _positive(value):
    return type(value) in (int, float) and math.isfinite(value) and value > 0


def _literal(expr):
    _check(isinstance(expr, ast.Constant) and _positive(expr.value))
    return expr.value


def _argument(expr, name):
    return one((k.value for k in expr.keywords if k.arg == name), f"缺少唯一的 {name} 实参")


def _local(scope, call, expr, references, *, signed=False):
    _check(isinstance(expr, ast.Name), "请使用显式命名的局部数值参数")
    name = expr.id
    stores = [n for n in ast.walk(scope) if isinstance(n, ast.Name) and n.id == name
              and not isinstance(n.ctx, ast.Load)]
    assignments = [n for n in scope.body if isinstance(n, ast.Assign) and len(n.targets) == 1
                   and n.targets == stores]
    assignment = one(assignments, "参数必须在本函数内直接且唯一赋值")
    _check(assignment.end_lineno < call.lineno, "参数赋值须在构造之前")
    for n in ast.walk(scope):
        if isinstance(n, ast.arg) and n.arg == name:
            raise SourceError("参数与函数实参同名，需先核对实际覆盖")
        if isinstance(n, (ast.Global, ast.Nonlocal, ast.Import, ast.ImportFrom, ast.Try,
                          ast.Match, ast.With, ast.Lambda, ast.ClassDef, ast.AsyncFunctionDef)):
            raise SourceError("当前函数含无法独立证明的作用域")
        if isinstance(n, ast.FunctionDef) and n is not scope:
            raise SourceError("参数可能被闭包引用，需先确认作用范围")
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id in {
                "eval", "exec", "globals", "locals", "vars"}:
            raise SourceError("参数可能存在动态读取，暂不修改")
    readers = [n for n in ast.walk(scope) if isinstance(n, ast.Name)
               and n.id == name and isinstance(n.ctx, ast.Load)]
    if set(readers) != set(references):
        raise SourceError(f"参数 {name} 有 {len(readers)} 处读取，共享范围无法拆分。未修改任何成员。")
    if not signed:
        _literal(assignment.value)
    return assignment.value


def _diameter(scope, call):
    radius = _argument(call, "radius")
    factor = 2
    if isinstance(radius, ast.BinOp) and isinstance(radius.op, ast.Div) and _literal(radius.right) == 2:
        radius = radius.left
        factor = 1
    origin = _local(scope, call, radius, [radius])
    return Scalar(radius.id, origin, [radius], factor, "setDiameter")


def _depth(scope, call, target, tool):
    base = _argument(call, "bottom_face_center")
    height = _argument(call, "height")
    _check(isinstance(base, ast.Tuple) and len(base.elts) == 3
           and math.dist(target["axis"], [0, 0, -1]) < 1e-7, "仅支持从板顶沿负 Z 轴加工的平底盲孔")
    z = base.elts[2]
    _check(isinstance(z, ast.BinOp) and isinstance(z.op, ast.Sub) and isinstance(z.right, ast.Name),
           "请以板面高度减去独立孔深定义刀具止面")
    if isinstance(z.left, ast.Name):
        tops = [n.value for n in scope.body if isinstance(n, ast.Assign) and len(n.targets) == 1
                and isinstance(n.targets[0], ast.Name) and n.targets[0].id == z.left.id]
        top = _literal(one(tops, "板面基准不唯一"))
    else:
        top = _literal(z.left)
    _check(isinstance(height, ast.BinOp) and isinstance(height.op, ast.Add)
           and isinstance(height.left, ast.Name) and height.left.id == z.right.id,
           "工具长度未绑定到同一孔深参数")
    overrun = _literal(height.right)
    refs = [z.right, height.left]
    origin = _local(scope, call, z.right, refs)
    _check(abs(top - target["entryMm"][2]) <= 1e-6
           and abs(overrun + origin.value - tool["height"]) <= 1e-6
           and abs(top - origin.value - tool["bottom_face_center"][2]) <= 1e-6,
           "孔深来源、入口基准与刀具越程不一致")
    return Scalar(z.right.id, origin, refs, 1, "setDepth")


def _thickness(scope, call, target):
    # A datum at local Z=0, a single rectangular stock and explicit top-relative bores.
    constructors = [n.value for n in scope.body if isinstance(n, ast.Assign)
                    and isinstance(n.value, ast.Call) and isinstance(n.value.func, ast.Attribute)]
    boxes = [c for c in constructors if c.func.attr == "make_box_rsolid"]
    box = one((c for c in boxes if isinstance(_argument(c, "depth"), ast.Name)), "板坯构造必须唯一")
    base = _argument(box, "bottom_face_center")
    _check(isinstance(base, ast.Tuple) and len(base.elts) == 3 and isinstance(base.elts[2], ast.Constant)
           and type(base.elts[2].value) in (int, float) and base.elts[2].value == 0, "板底须固定在局部 Z=0")
    thickness = _argument(box, "depth")
    _check(isinstance(thickness, ast.Name), "板厚没有独立参数")
    refs = [thickness]
    for other in boxes:
        if other is box:
            continue
        length = _argument(other, "depth")
        _check(isinstance(length, ast.BinOp) and isinstance(length.op, ast.Add)
               and isinstance(length.left, ast.Name) and length.left.id == thickness.id,
               "通槽未跟随板厚变化")
        refs.append(length.left)
    for c in constructors:
        if c.func.attr != "make_cylinder_rsolid":
            continue
        point = _argument(c, "bottom_face_center")
        _check(isinstance(point, ast.Tuple) and len(point.elts) == 3)
        z = point.elts[2]
        length = _argument(c, "height")
        if isinstance(z, ast.BinOp) and isinstance(z.op, ast.Sub) and isinstance(z.left, ast.Name):
            _check(z.left.id == thickness.id and not any(isinstance(n, ast.Name)
                   and n.id == thickness.id for n in ast.walk(z.right)), "孔底未跟随同一板顶基准")
            refs.append(z.left)
        elif (isinstance(length, ast.BinOp) and isinstance(length.op, ast.Add)
              and isinstance(length.left, ast.Name) and length.left.id == thickness.id):
            _check(c is not call, "所选孔必须是平底盲孔")
            refs.append(length.left)
        else:
            raise SourceError("其他刀具与板厚的跟随关系无法证明")
    origin = _local(scope, box, thickness, refs)
    _check(call in constructors and abs(origin.value - target["entryMm"][2]) <= 1e-6,
           "板厚实参和所选孔的入口不一致")
    return Scalar(thickness.id, origin, refs, 1, "setThickness")


def _position(scope, call, index):
    point = _argument(call, "bottom_face_center")
    _check(isinstance(point, ast.Tuple) and len(point.elts) == 3, "需独立的孔位坐标")
    expr = point.elts[index]
    if isinstance(expr, ast.Name):
        origin = _local(scope, call, expr, [expr], signed=True)
        name, refs = expr.id, [expr]
    else:
        origin = expr
        name, refs = f"孔心{'XY'[index]}坐标", []
    value = ast.literal_eval(origin)
    _check(type(value) in (float, int) and math.isfinite(value), "孔位不是独立的有限实数")
    return Scalar(name, origin, refs, 1, "moveBore")


def derive(raw, path, chain, target, tool, diameter_mm, depth_mm, thickness_mm=None, offset_mm=None):
    src = _Source(raw.decode())
    site = one(chain, "显式参数需要直接追溯到构造调用，暂不支持多层包装")
    _check(site["path"] == path and site["fileSha256"] == src.digest)
    scope = one((n for n in src.tree.body if isinstance(n, ast.FunctionDef)
                 and n.name == site["scope"]), "无法证明唯一函数作用域")
    _check(not scope.decorator_list)
    call = one((n for n in ast.walk(scope) if isinstance(n, ast.Call)
                and src.record(n) == site["call"]), "需要唯一有效的调用记录")
    _check(isinstance(call.func, ast.Attribute) and call.func.attr == "make_cylinder_rsolid"
           and not call.args and all(k.arg for k in call.keywords)
           and site["parameter"] == "radius" and src.record(_argument(call, "radius")) == site["expression"])
    _check(any(isinstance(stmt, ast.Assign) and stmt.value is call for stmt in scope.body),
           "当前仅允许直接赋值的圆柱刀具")
    _check(_positive(diameter_mm))
    if offset_mm is not None:
        _check(depth_mm is None and thickness_mm is None and diameter_mm == target["diameterMm"]
               and type(offset_mm) is list and len(offset_mm) == 2
               and all(type(d) in (int, float) and math.isfinite(d) for d in offset_mm)
               and sum(d != 0 for d in offset_mm) == 1, "孔位需沿单个局部轴移动")
        index = 0 if offset_mm[0] else 1
        spec = _position(scope, call, index)
        original = target["entryMm"][index]
        requested = original + offset_mm[index]
        label, keep = f"孔心{'XY'[index]}坐标", "孔深"
    elif thickness_mm is not None:
        _check(_positive(thickness_mm) and depth_mm is None and diameter_mm == target["diameterMm"],
               "请单独调整板厚")
        spec = _thickness(scope, call, target)
        original, requested = target["entryMm"][2], thickness_mm
        keep, label = "孔深", "板厚"
    elif depth_mm is None:
        spec = _diameter(scope, call)
        original, requested = target["diameterMm"], diameter_mm
        keep = "孔深与止面"
        label = "直径"
    else:
        _check(_positive(depth_mm) and diameter_mm == target["diameterMm"], "不接受同时改变孔深和直径")
        spec = _depth(scope, call, target, tool)
        original, requested = target["depthMm"], depth_mm
        keep = "直径与入口"
        label = "深度"
    parameter_value = ast.literal_eval(spec.origin)
    _check(abs(parameter_value * spec.factor - original) <= 1e-6
           and abs(requested - original) > 0.01, "参数与原生成品不一致或尺寸变化过小")
    start, end = src.bounds(spec.origin)
    value = requested / spec.factor
    edited = raw[:start] + repr(value).encode("ascii") + raw[end:]
    _check(raw != edited)
    identity = [path, scope.name, spec.name]
    if offset_mm is not None and not spec.readers:
        statement = one((n for n in scope.body if isinstance(n, ast.Assign) and n.value is call),
                        "孔位常量没有独立的刀具定义")
        owner = one(statement.targets, "孔位常量无法唯一归属")
        _check(isinstance(owner, ast.Name), "刀具定义需有明确名称")
        identity.append(owner.id)
    key = "P_" + digest(identity)[:16]
    info = dict(parameter=spec.name, originalMm=original, valueMm=requested, defaultMm=parameter_value,
                parameterOriginalMm=parameter_value, parameterValueMm=value,
                impact=[f"所选孔{label} {original:g} → {requested:g} mm"],
                preserve=[keep, "孔位和轴向", "所有其他孔", "装配放置"],
                shared=False, operation=spec.kind, unit="mm")
    if offset_mm is not None:
        info.update(axis="XY"[index], offsetMm=offset_mm,
                    preserve=["另一方向坐标", "孔径、深度和轴向", "其他孔与板厚", "装配放置"])
    if thickness_mm is not None:
        info.update(impact=[f"整块安装板厚度 {original:g} → {requested:g} mm", "顶面和所有盲孔止面同步移动"],
                    preserve=["底面 Z=0", "各孔直径、盲孔深度和横向位置", "底面轮廓及贯通结构", "装配放置"])
    origin = src.record(spec.origin)
    evidence = dict(scope=scope.name, origin=origin, readers=[src.record(n) for n in spec.readers],
                    writeSet=[origin], memberKey=key, callCount=1, unit="mm",
                    sourceInfo=info, parameterImpact=dict(uses=len(spec.readers), shared=False,
                    scope="oneCylinder", notice="仅修改所选刀具的独立尺寸参数。"))
    if thickness_mm is not None:
        evidence["parameterImpact"].update(uses=len(spec.readers), scope="stock",
                                            notice="整个板坯按固定底面改变厚度，保留盲孔深度和贯通性。")
    return edited.decode(), evidence
