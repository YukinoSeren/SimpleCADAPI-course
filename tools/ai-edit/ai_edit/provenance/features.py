"""Strict source templates for one extra vertical tool or a measured through slot."""
from __future__ import annotations

import ast
import math

from ..contract import digest
from ..plan_guard import _Source
from .syntax import SourceError, one
from .scalar import _argument, _check, _local, _positive


def _number(x):
    return type(x) in (int, float) and math.isfinite(x) and abs(x) < 1e5


def _value(node):
    number = ast.literal_eval(node)
    _check(_number(number))
    return number


def _construct(src, chain, path, with_rib):
    item = one(chain, "新特征仅支持直接的圆柱调用")
    _check(item["fileSha256"] == src.digest and item["path"] == path)
    scope = one((s for s in src.tree.body if isinstance(s, ast.FunctionDef)
                 and s.name == item["scope"]), "构造函数不唯一")
    _check(not scope.decorator_list and not scope.args.args and not scope.args.kwonlyargs
           and not scope.args.posonlyargs and not scope.args.vararg and not scope.args.kwarg
           and all(isinstance(n, ast.Assign) for n in scope.body[:-1]),
           "仅支持没有分支、包装或装配实参的直接构造")
    assignments = {}
    for stmt in scope.body[:-1]:
        name = one(stmt.targets, "不接受连续赋值")
        _check(isinstance(name, ast.Name) and name.id not in assignments)
        assignments[name.id] = stmt.value
    last = scope.body[-1]
    _check(isinstance(last, ast.Return) and isinstance(last.value, ast.Call))
    cut = last.value
    _check(isinstance(cut.func, ast.Attribute) and isinstance(cut.func.value, ast.Name)
           and cut.func.attr == "cut_rsolid" and len(cut.args) == 2 and isinstance(cut.args[1], ast.List)
           and isinstance(cut.args[0], ast.Name), "需在同一函数内直接构造板坯和切削列表")
    alias = cut.func.value.id
    _check(alias not in assignments)
    one((imp for n in src.tree.body if isinstance(n, ast.Import) for imp in n.names
         if imp.name == "simplecadapi" and (imp.asname or imp.name) == alias), "需直接导入建模模块")
    stock = assignments[cut.args[0].id]
    web = None
    if with_rib:
        _check(isinstance(stock, ast.Call) and isinstance(stock.func, ast.Attribute)
               and isinstance(stock.func.value, ast.Name) and stock.func.value.id == alias
               and stock.func.attr == "union_rsolid" and len(stock.args) == 1
               and isinstance(stock.args[0], ast.List) and len(stock.args[0].elts)==2
               and all(isinstance(n, ast.Name) for n in stock.args[0].elts), "需证明只有板和单根筋参与合并")
        stock, web = [assignments[n.id] for n in stock.args[0].elts]
    tools = cut.args[1]
    _check(0 < len(tools.elts) <= 32 and all(isinstance(n, ast.Name) for n in tools.elts)
           and len(set(n.id for n in tools.elts)) == len(tools.elts))
    calls = [assignments[n.id] for n in tools.elts]
    for call in [stock, *calls, *([web] if with_rib else [])]:
        _check(isinstance(call, ast.Call) and not call.args and isinstance(call.func, ast.Attribute)
               and isinstance(call.func.value, ast.Name) and call.func.value.id == alias
               and call.func.attr in ("make_cylinder_rsolid", "make_box_rsolid")
               and all(k.arg for k in call.keywords))
    anchor = one((c for c in calls if src.record(c) == item["call"]), "找不到选中孔的直接布尔工具")
    _check(anchor.func.attr == "make_cylinder_rsolid" and item["parameter"] == "radius"
           and src.record(_argument(anchor, "radius")) == item["expression"]
           and stock.func.attr == "make_box_rsolid")
    top = _argument(stock, "depth")
    _check(isinstance(top, ast.Name))
    return scope, assignments, last, alias, top.id, tools, anchor, calls, web


def _rib(src, scope, web, values, top, width, before):
    _check(web.func.attr == "make_box_rsolid")
    variable = _argument(web, "height")
    origin = _local(scope, web, variable, [variable])
    length, height = _value(_argument(web,"width")), _value(_argument(web,"depth"))
    point = _argument(web,"bottom_face_center")
    _check(isinstance(point, ast.Tuple) and len(point.elts)==3)
    x,y,z = point.elts
    _check(isinstance(z, ast.BinOp) and isinstance(z.op, ast.Sub)
           and isinstance(z.left, ast.Name) and z.left.id == top, "筋底基准未绑定到板顶")
    overlap = _value(z.right)
    _check(0 < overlap < height and abs(_value(values[top])-before["baseZMm"]) <= 1e-6
           and abs(height-overlap-before["heightMm"]) <= 1e-6
           and abs(origin.value-before["widthMm"]) <= 1e-6
           and abs(length-before["lengthMm"]) <= 1e-6
           and math.dist([_value(x),_value(y)], before["centerMm"]) <= 1e-6
           and _positive(width) and width < length and abs(width-origin.value) > 0.01,
           "筋的定位、尺寸或单一参数身份无法核实")
    start, end = src.bounds(origin)
    text = src.raw[:start] + repr(width).encode("ascii") + src.raw[end:]
    info = dict(operation="setRibWidth", parameter=variable.id, originalMm=before["widthMm"],
                valueMm=width, defaultMm=origin.value, unit="mm", shared=False,
                ribBefore=before, ribAfter={**before,"widthMm":width},
                impact=["唯一矩形筋沿局部 Y 轴两侧等量变化"],
                preserve=["筋中心线、筋长和筋高", "原孔位与尺寸", "板底及装配放置"])
    return text.decode(), info, [origin], [variable]


def _slot(src, scope, calls, top, width, before):
    call = one((c for c in calls if c.func.attr == "make_box_rsolid"), "矩形通槽刀具不能唯一识别")
    variable = _argument(call, "height")
    origin = _local(scope, call, variable, [variable])
    length = _value(_argument(call, "width"))
    z = _argument(call, "depth")
    center = _argument(call, "bottom_face_center")
    _check(isinstance(z, ast.BinOp) and isinstance(z.op, ast.Add)
           and isinstance(z.left, ast.Name) and z.left.id == top
           and isinstance(center, ast.Tuple) and len(center.elts) == 3,
           "通槽必须跟随板厚并从底面外开始切削")
    x, y, start = map(_value, center.elts)
    _check(start < 0 < start + _value(z.right) and before["through"] is True
           and abs(origin.value-before["widthMm"]) <= 1e-6
           and abs(length-before["lengthMm"]) <= 1e-6
           and math.dist([x,y], before["centerMm"]) <= 1e-6
           and _positive(width) and width < length and abs(width-origin.value) > 0.01,
           "槽宽与唯一矩形贯通特征的实测不符")
    start, end = src.bounds(origin)
    text = src.raw[:start] + repr(width).encode("ascii") + src.raw[end:]
    info = dict(operation="setSlotWidth", parameter=variable.id, originalMm=before["widthMm"],
                valueMm=width, defaultMm=origin.value, unit="mm", shared=False,
                slotBefore=before, slotAfter={**before, "widthMm":width},
                impact=["唯一矩形通槽沿局部 Y 对称调整两侧壁"],
                preserve=["槽中心、长度和贯通状态", "孔位与尺寸", "板厚和装配放置"])
    return text.decode(), info, [origin], [variable]


def _add(src, scope, assignments, last, alias, top, tools, anchor, target, bore):
    _check(type(bore) is dict and set(bore) == {"diameterMm","depthMm","offsetMm"})
    dia, depth, offset = bore["diameterMm"], bore["depthMm"], bore["offsetMm"]
    _check(_positive(dia) and _positive(depth) and type(offset) is list and len(offset) == 2
           and all(map(_number, offset)) and math.hypot(*offset) > 0)
    _check(0 < depth < _value(assignments[top])
           and abs(_value(assignments[top])-target["entryMm"][2]) < 1e-6)
    center = _argument(anchor, "bottom_face_center")
    _check(isinstance(center, ast.Tuple) and len(center.elts) == 3)
    # Offsets refer to the confirmed original location. Commit explicit local
    # coordinates, not a hidden dependency on the next edit of the anchor.
    for expr, actual in zip(center.elts[:2], target["entryMm"][:2], strict=True):
        value = _value(assignments[expr.id] if isinstance(expr, ast.Name) else expr)
        _check(abs(value-actual) < 1e-6, "基准孔的实际中心与坐标参数不一致")
    used = {n.id for n in ast.walk(src.tree) if isinstance(n, ast.Name)}
    suffix = 1
    while True:
        prefix = f"bore_{suffix}"
        names = [prefix+tail for tail in ("_diameter","_depth","_x","_y","_tool")]
        if not set(names) & used:
            break
        suffix += 1
    diameter, hole_depth, x, y, tool = names
    px, py = [v+d for v,d in zip(target["entryMm"][:2], offset, strict=True)]
    start = src.starts[last.lineno-1]
    indent = src.raw[start:src.bounds(last)[0]].decode()
    _check(indent and indent.isspace(), "切削语句前包含其他操作")
    lines = [f"{diameter} = {dia!r}", f"{hole_depth} = {depth!r}",
             f"{x} = {px!r}", f"{y} = {py!r}",
             f"{tool} = {alias}.make_cylinder_rsolid(",
             f"    radius={diameter} / 2, height={hole_depth} + 1,",
             f"    bottom_face_center=({x}, {y}, {top} - {hole_depth}), axis=(0, 0, 1))"]
    block = "".join(indent + line + src.eol for line in lines)
    insert = src.bounds(tools.elts[-1])[1]
    text = (src.raw[:start] + block.encode() + src.raw[start:insert]
            + f", {tool}".encode() + src.raw[insert:])
    info = dict(operation="addBlindBore", parameter=diameter, originalMm=0, valueMm=dia,
                newBore=bore, shared=False, unit="mm",
                impact=[f"板顶新增 Ø{dia:g} mm、深 {depth:g} mm 的平底盲孔",
                        f"以当前所选孔定位，局部中心 ({px:g}, {py:g}) mm。保存后孔位独立调整。"],
                preserve=["基准孔及其他孔槽", "板厚和底面", "装配放置"])
    return text.decode(), info, [last,tools], [center]


def _corner(src, last, alias, values, top, spec, target):
    _check(type(spec) is dict and set(spec)=={"radiusMm","corner"} and _positive(spec["radiusMm"]))
    xy = spec["corner"]
    _check(type(xy) is list and len(xy)==2 and all(type(s) is int and s in (-1,1) for s in xy))
    source = last.value.args[0]
    blank = values[source.id]
    center = ast.literal_eval(_argument(blank,"bottom_face_center"))
    _check(type(center) is tuple and center==(0,0,0) and all(_number(v) for v in center),
           "仅支持以局部原点为底面中心的板坯")
    thickness = _value(values[top])
    _check(abs(target["entryMm"][2]-thickness) <= 1e-6)
    radius = spec["radiusMm"]
    _check(all(radius < _value(_argument(blank,k))/2 for k in ("width","height")))
    reserved = {"corner_radius","corner_edge","corner_stock","corner_item"}
    _check(not any(isinstance(n,ast.Name) and n.id in reserved for n in ast.walk(src.tree)),
           "已有圆角或生成的名称重复")
    start = src.starts[last.lineno-1]
    indent = src.raw[start:src.bounds(last)[0]].decode()
    _check(indent and indent.isspace())
    # Only the uncut, axis-aligned centered rectangular stock is enumerated.
    # Tuple unpacking refuses a missing or ambiguous edge on every rebuild.
    lines = [f"corner_radius = {radius!r}",
             f"corner_edge, = [corner_item for corner_item in {alias}.ql.edges().resolve({source.id})",
             f"                if corner_item.get_start_vertex().get_coordinates()[0] * {xy[0]} > 1e-6",
             f"                and corner_item.get_start_vertex().get_coordinates()[1] * {xy[1]} > 1e-6",
             "                and corner_item.get_start_vertex().get_coordinates()[2]",
             "                != corner_item.get_end_vertex().get_coordinates()[2]]",
             f"corner_stock = {alias}.fillet_rsolid(solid={source.id}, edges=[corner_edge], radius=corner_radius)"]
    block = "".join(indent + line + src.eol for line in lines)
    a,b = src.bounds(source)
    text = src.raw[:start] + block.encode() + src.raw[start:a] + b"corner_stock" + src.raw[b:]
    info = dict(operation="addCornerFillet",parameter="corner_radius",originalMm=0,valueMm=radius,
                plateThicknessMm=thickness,fillet=spec,unit="mm",shared=False,
                impact=[f"局部 X{xy[0]:+d}、Y{xy[1]:+d} 象限的一条竖边加工 R{radius:g} mm 圆角"],
                preserve=["其他三条竖边", "全部孔槽和板厚", "装配放置"])
    return text.decode(), info, [last,source], [blank]


def feature(raw, path, chain, target, bore, width, before, rib=None, rib_before=None, fillet=None):
    src = _Source(raw.decode())
    scope, values, last, alias, top, tools, anchor, calls, web = _construct(src, chain, path, rib is not None)
    if fillet is not None:
        edited, info, writes, readers = _corner(src,last,alias,values,top,fillet,target)
    elif rib is not None:
        edited, info, writes, readers = _rib(src, scope, web, values, top, rib, rib_before)
    elif bore is not None:
        edited, info, writes, readers = _add(src, scope, values, last, alias, top, tools, anchor, target, bore)
    else:
        edited, info, writes, readers = _slot(src, scope, calls, top, width, before)
    ast.parse(edited)
    key = "F_" + digest([path, scope.name, info["parameter"]])[:16]
    return edited, dict(scope=scope.name, callCount=1, sourceInfo=info, origin=src.record(writes[0]),
                       memberKey=key, writeSet=list(map(src.record,writes)), readers=list(map(src.record,readers)),
                       unit="mm", parameterImpact=dict(uses=1, shared=False, scope=info["operation"],
                                                       notice=info["impact"][0]))
