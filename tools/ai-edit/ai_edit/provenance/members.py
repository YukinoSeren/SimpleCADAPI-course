"""Small, reviewed rewrite grammar. No model-produced text is executed or spliced."""
from __future__ import annotations

import ast
import math

from .syntax import SourceError, digest, one, require_global_table
from .overrides import override_edits
from .trace import EPS

MEMBERS = "_sca_members"
KEY = "_sca_member"
RADII = "_sca_radius_mm"
POINT = "_sca_point"
KEYS = "_sca_keys"


def literal(expression):
    if not isinstance(expression, ast.Constant) or type(expression.value) not in (int, float):
        raise SourceError("半径必须是可证实的局部数值")
    if not math.isfinite(expression.value) or expression.value <= 0:
        raise SourceError("半径不是有限正数")
    return expression.value


def numeric_origin(site):
    expr = site.expression
    if isinstance(expr, ast.Name):
        # A named scalar is editable only if it is a local, single-assignment literal.
        assignment = site.module.assignment(expr.id, site.scope)
        return assignment.value, site.module.loads(expr.id, site.scope)
    return expr, [expr]


def single(site, radius, new_radius, binding):
    module = site.module
    origin, readers = numeric_origin(site)
    if abs(literal(origin) - radius) > EPS:
        raise SourceError("有效半径与实参不符")
    # Split only this use when a scalar drives other calls in the scope.
    where = origin if len(readers) == 1 else site.expression
    binding.update(origin=module.record(origin), readers=[module.record(r) for r in readers],
                   writeSet=[module.record(where)])
    binding["parameterImpact"] = {
        "uses": len(readers),
        "scope": "call" if len(readers) > 1 else "literal",
        "shared": len(readers) > 1,
        "notice": (f"共享半径有 {len(readers)} 处读取。只能拆分所选调用，其他读取保持原值。"
                   if len(readers) > 1 else "单一参数读取，只修改已定位的数值。"),
    }
    text = module.rewrite([(*module.offsets(where), repr(new_radius))])
    return ("L1" if len(readers) == 1 else "L2"), module.raw.decode(), text


def verify_members(peers, records, named):
    if len(peers) != len(records) or len(set(records.values())) != len(records):
        raise SourceError("孔位声明与实际成员不一一对应")
    actual = {}
    for tool in peers:
        site = tool.sites[-1]
        if site.member is None or site.member in actual or (site.key is not None) != named:
            raise SourceError("运行期成员缺失或重复")
        if math.dist(site.member, tool.node.params["bottom_face_center"][:2]) > EPS:
            raise SourceError("迭代坐标与刀具中心不一致")
        if named and records.get(site.key) != site.member:
            raise SourceError("成员键与坐标记录不一致")
        actual[site.member] = tool.node.params["radius"]
    if set(actual) != set(records.values()):
        raise SourceError("孔组运行时成员与声明不符")
    return actual


def table(module, declaration, named):
    if not isinstance(declaration.value, ast.Tuple):
        raise SourceError("P1 仅支持静态元组声明的孔位")
    records, edits = {}, []
    for item in declaration.value.elts:
        if not isinstance(item, ast.Tuple) or len(item.elts) != 2:
            raise SourceError("无法安全命名孔位记录")
        if named:
            key = ast.literal_eval(item.elts[0])
            pair = ast.literal_eval(item.elts[1])
        else:
            # Mint a name once and store it on the record. Rebuilds read the name;
            # neither coordinates nor a sequence index participate in the lookup.
            token = (module.sha + str(module.offsets(item))).encode()
            key = "H_" + digest(token)[:12]
            pair = ast.literal_eval(item)
            edits.append((*module.offsets(item), f"({key!r}, {module.text(item)})"))
        if (not isinstance(key, str) or not key or key in records or not isinstance(pair, tuple)
                or len(pair) != 2 or not all(type(v) in (int, float) and math.isfinite(v) for v in pair)):
            raise SourceError("孔组成员键重复或坐标无效")
        records[key] = pair
    return records, edits


def existing(site, records, actual, new_radius, binding):
    module, expr = site.module, site.expression
    if not (isinstance(expr, ast.Call) and isinstance(expr.func, ast.Attribute)
            and isinstance(expr.func.value, ast.Name) and expr.func.value.id == RADII
            and expr.func.attr == "get" and len(expr.args) == 2 and not expr.keywords
            and isinstance(expr.args[0], ast.Name) and expr.args[0].id == KEY):
        raise SourceError("现有成员覆盖的表达式未经验证")
    declared = module.assignment(RADII, site.scope).value
    if not isinstance(declared, ast.Dict):
        raise SourceError("现有成员覆盖不是字典")
    overrides = ast.literal_eval(declared)
    if len(overrides) != len(declared.keys) or not set(overrides) <= records.keys():
        raise SourceError("覆盖中有重复或失效的成员键")
    default = expr.args[1]
    if isinstance(default, ast.Name):
        default = module.assignment(default.id, site.scope).value
    for key, pair in records.items():
        radius = overrides.get(key, literal(default))
        if type(radius) not in (int, float) or not math.isfinite(radius) or abs(radius - actual[pair]) > EPS:
            raise SourceError("现有覆盖与实测不一致")
    edits = override_edits(module.raw, declared, site.key, new_radius)
    binding.update(origin=module.record(declared), memberKey=site.key, writeSet=[module.record(declared)])
    return "L2", module.raw.decode(), module.rewrite(edits)


def grouped(site, comp, peers, new_radius, binding):
    module = site.module
    if len(comp.generators) != 1 or comp.generators[0].ifs or comp.elt is not site.call:
        raise SourceError("无法安全改写筛选或嵌套孔组")
    loop = comp.generators[0]
    if not isinstance(loop.iter, ast.Name) or not isinstance(loop.target, ast.Tuple):
        raise SourceError("孔组不是直接的成员迭代")
    declaration = module.assignment(loop.iter.id, module.tree)
    require_global_table(module.raw.decode("utf-8-sig"), site.scope, loop.iter.id)
    named = loop.iter.id == MEMBERS
    records, edits = table(module, declaration, named)
    actual = verify_members(peers, records, named)
    key = one((k for k, pair in records.items() if pair == site.member), "无法确认唯一成员")
    readers = module.loads(loop.iter.id)
    binding["parameterImpact"] = {
        "uses": len(peers), "scope": "member", "shared": len(peers) > 1,
        "notice": f"孔组共 {len(peers)} 个成员。仅覆盖选中成员的半径，孔位仍按共同声明联动。",
    }
    binding.update(memberKey=key, members=[{"key": k, "pointMm": list(p), "radiusMm": actual[p]}
                                           for k, p in records.items()],
                   readers=[module.record(r) for r in readers],
                   table=module.record(declaration), shared=loop.iter.id, memberTable=MEMBERS,
                   overrideName=RADII)
    if named:
        return existing(site, records, actual, new_radius, binding)
    reserved = {MEMBERS, KEY, RADII, KEYS, POINT}
    for node in ast.walk(module.tree):
        name = getattr(node, "id", None) or getattr(node, "arg", None) or getattr(node, "name", None)
        if name in reserved or (name in {"len", "tuple", "set", "ValueError"}
                                and not isinstance(getattr(node, "ctx", None), ast.Load)):
            raise SourceError("生成的标识符与原模块冲突")
    origin, _ = numeric_origin(site)
    if any(abs(literal(origin) - observed) > EPS for observed in actual.values()):
        raise SourceError("共享默认半径不唯一")
    assignment = module.parent[comp]
    if not isinstance(assignment, ast.Assign) or module.parent[assignment] is not site.scope:
        raise SourceError("成员覆盖必须局限在直接构造函数内")

    # The public tuple is still the original sequence of pairs for every other reader.
    edits.append((*module.offsets(declaration.targets[0]), MEMBERS))
    after = module.offsets(declaration)[1]
    tail = module.raw[after:].split(b"\n", 1)[0].strip()
    if tail and not tail.startswith(b"#"):
        raise SourceError("共享声明与其他语句在同一行")
    insert = module.lines[declaration.end_lineno]
    public = f"{loop.iter.id} = tuple({POINT} for {KEY}, {POINT} in {MEMBERS})"
    edits.extend([(insert, insert, public + module.eol),
                  (*module.offsets(loop.target), f"{KEY}, ({module.text(loop.target)})"),
                  (*module.offsets(loop.iter), MEMBERS),
                  (*module.offsets(site.expression), f"{RADII}.get({KEY}, {module.text(site.expression)})")])
    # A whole line can contain a second statement before the comprehension.
    start = module.lines[assignment.lineno - 1]
    indent = module.raw[start:module.offsets(assignment)[0]].decode()
    indent = indent[:len(indent) - len(indent.lstrip())]
    if not indent:
        raise SourceError("找不到局部赋值的缩进")

    def render(mapping):
        lines = [
            f"{RADII} = {mapping!r}",
            f"{KEYS} = [{KEY} for {KEY}, {POINT} in {MEMBERS}]",
            f"if len(set({KEYS})) != len({KEYS}) or not set({RADII}).issubset({KEYS}):",
            '    raise ValueError("孔组成员重复或覆盖目标已删除")',
        ]
        local = "".join(indent + line + module.eol for line in lines)
        return module.rewrite([*edits, (start, start, local)])

    binding.update(origin=module.record(origin), writeSet=[module.record(declaration), module.record(comp)],
                   sharedInterface=public)
    return "L2", render({}), render({key: new_radius})


def rewrite(run, tool, new_radius, binding):
    site = tool.sites[-1]
    peers = [t for t in run.tools if t.sites and t.sites[-1].call is site.call]
    if any(t.node.graph_id != tool.node.graph_id for t in peers):
        raise SourceError("同一调用作用于多个零件定义")
    binding.update(scope=site.scope.name, callCount=len(peers), unit="mm", radiusMm=new_radius)
    comp = site.module.enclosing(site.call, ast.ListComp)
    if comp:
        return grouped(site, comp, peers, new_radius, binding)
    if len(peers) != 1 or site.module.enclosing(site.call, (ast.For, ast.While, ast.GeneratorExp)):
        raise SourceError("共享半径没有可证明的成员身份")
    return single(site, tool.node.params["radius"], new_radius, binding)
