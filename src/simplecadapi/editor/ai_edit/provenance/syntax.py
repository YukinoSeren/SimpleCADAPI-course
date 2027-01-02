"""Frozen UTF-8 source ranges and argument origin across direct Python calls."""
from __future__ import annotations

import ast
import codecs
import dis
import symtable
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
from types import FrameType


class SourceError(ValueError):
    """Incomplete or contradictory evidence. The editor must request reselection."""


def one(items, message):
    items = list(items)
    if len(items) != 1:
        raise SourceError(f"{message}（匹配 {len(items)} 项）")
    return items[0]


def span(node):
    return [node.lineno, node.end_lineno, node.col_offset, node.end_col_offset]


def digest(data):
    return sha256(data).hexdigest()


def require_global_table(text, scope, name):
    """Check Python's actual lexical binding, including arguments and import aliases."""
    symbols = symtable.symtable(text, "<孔组来源>", "exec")
    function = one((child for child in symbols.get_children()
                    if child.get_name() == scope.name and child.get_lineno() == scope.lineno),
                   "无法证明孔组位于模块的直接构造函数中")
    try:
        use, declaration = function.lookup(name), symbols.lookup(name)
    except KeyError as exc:
        raise SourceError("无法证明孔位表的作用域") from exc
    if (not use.is_global() or use.is_assigned() or use.is_imported()
            or declaration.is_imported() or declaration.is_namespace()):
        raise SourceError("孔位表存在形参遮蔽或其他绑定，无法证明共享来源")


class Module:
    """AST columns are UTF-8 byte offsets, including in files with Chinese comments."""

    def __init__(self, root: Path, path: Path):
        self.path = path
        self.relative = path.relative_to(root).as_posix()
        self.raw = path.read_bytes()
        self.sha = digest(self.raw)
        self.tree = ast.parse(self.raw.decode("utf-8-sig"))
        self.parent = {item: node for node in ast.walk(self.tree) for item in ast.iter_child_nodes(node)}
        self.lines = [len(codecs.BOM_UTF8) if self.raw.startswith(codecs.BOM_UTF8) else 0]
        self.lines.extend(i + 1 for i, value in enumerate(self.raw) if value == 10)
        self.eol = "\r\n" if b"\r\n" in self.raw else "\n"

    def enclosing(self, node, kind):
        while node in self.parent:
            node = self.parent[node]
            if isinstance(node, kind):
                return node
        return None

    def offsets(self, node):
        return (self.lines[node.lineno - 1] + node.col_offset,
                self.lines[node.end_lineno - 1] + node.end_col_offset)

    def text(self, node):
        start, end = self.offsets(node)
        return self.raw[start:end].decode()

    def record(self, node):
        return {"kind": type(node).__name__, "line": node.lineno, "endLine": node.end_lineno,
                "utf8Column": node.col_offset, "endUtf8Column": node.end_col_offset,
                "sha256": digest(self.text(node).encode())}

    def rewrite(self, edits):
        if digest(self.path.read_bytes()) != self.sha:
            raise SourceError("定位后源码发生变化")
        raw = self.raw
        previous = len(raw) + 1
        for start, end, replacement in sorted(edits, reverse=True):
            if not 0 <= start <= end <= previous:
                raise SourceError("源码改动区间重叠")
            raw = raw[:start] + replacement.encode() + raw[end:]
            previous = start
        compile(raw, self.relative, "exec")
        return raw.decode()

    def at(self, frame: FrameType):
        offset = frame.f_lasti
        if hasattr(frame.f_code, "co_positions"):
            # Python 3.11+ may leave the caller at an inline CACHE instruction.
            position = next((i.positions for i in dis.get_instructions(frame.f_code, show_caches=True)
                             if i.offset == offset), None)
            calls = (n for n in ast.walk(self.tree) if isinstance(n, ast.Call)
                     and position is not None and span(n) == list(position))
        else:
            calls = (n for n in ast.walk(self.tree) if isinstance(n, ast.Call)
                     and n.lineno <= frame.f_lineno <= n.end_lineno)
        return one(calls, "调用列无法唯一定位")

    def loads(self, name, within=None):
        return [x for x in ast.walk(within or self.tree) if isinstance(x, ast.Name)
                and isinstance(x.ctx, ast.Load) and x.id == name]

    def assignment(self, name, within):
        stored = one((x for x in ast.walk(within) if isinstance(x, ast.Name) and x.id == name
                      and isinstance(x.ctx, ast.Store)), "参数或成员声明缺失或存在多次赋值")
        assignment = self.parent[stored]
        if (not isinstance(assignment, ast.Assign) or len(assignment.targets) != 1
                or assignment.targets[0] is not stored or self.parent[assignment] is not within):
            raise SourceError("只接受当前作用域直接赋值")
        return assignment


@dataclass(frozen=True)
class Site:
    module: Module
    call: ast.Call
    scope: ast.FunctionDef
    expression: ast.expr
    parameter: str
    member: tuple | None
    key: str | None

    def evidence(self):
        return {"path": self.module.relative, "fileSha256": self.module.sha, "scope": self.scope.name,
                "call": self.module.record(self.call), "parameter": self.parameter,
                "expression": self.module.record(self.expression)}


def iteration(module, call, frame):
    comp = module.enclosing(call, ast.ListComp)
    if not comp or len(comp.generators) != 1:
        return None, None
    target = comp.generators[0].target
    key = None
    if not isinstance(target, ast.Tuple) or len(target.elts) != 2:
        return None, None
    if isinstance(target.elts[1], ast.Tuple) and isinstance(target.elts[0], ast.Name):
        key = frame.f_locals.get(target.elts[0].id)
        target = target.elts[1]
    if len(target.elts) != 2 or not all(isinstance(item, ast.Name) for item in target.elts):
        return None, None
    # Read only the two loop operands. No environment, notebook globals or frame dump.
    pair = tuple(frame.f_locals.get(item.id) for item in target.elts)
    if not all(type(value) in (int, float) for value in pair):
        raise SourceError("成员值不是数值坐标")
    if key is not None and type(key) is not str:
        raise SourceError("成员键不是字符串")
    return pair, key


def argument(call, name, index):
    if any(isinstance(x, ast.Starred) for x in call.args) or any(k.arg is None for k in call.keywords):
        raise SourceError("动态解包的实参无法定位")
    candidates = [k.value for k in call.keywords if k.arg == name]
    if index is not None and index < len(call.args):
        candidates.append(call.args[index])
    return one(candidates, "半径实参不唯一")


def locate(root, frame, modules):
    parameter, index = "radius", 0
    inner = None
    result = []
    while frame and len(result) < 12:
        path = Path(frame.f_code.co_filename).resolve()
        if not path.is_relative_to(root) or path.suffix != ".py" or not path.is_file():
            break
        if path not in modules:
            modules[path] = Module(root, path)
        module = modules[path]
        call = module.at(frame)
        scope = module.enclosing(call, ast.FunctionDef)
        if scope is None or scope.name != frame.f_code.co_name and frame.f_code.co_name != "<listcomp>":
            raise SourceError("缺少静态函数范围")
        if inner and (not isinstance(call.func, ast.Name) or call.func.id != inner.name):
            raise SourceError("不支持动态包装器")
        expression = argument(call, parameter, index)
        pair, key = iteration(module, call, frame)
        result.append(Site(module, call, scope, expression, parameter, pair, key))
        if not isinstance(expression, ast.Name):
            return result
        params = [*scope.args.posonlyargs, *scope.args.args]
        names = [a.arg for a in params]
        all_params = [*names, *(a.arg for a in scope.args.kwonlyargs)]
        if expression.id not in all_params:
            return result
        if (scope.decorator_list or len(module.loads(expression.id, scope)) != 1
                or any(isinstance(x, ast.Name) and isinstance(x.ctx, ast.Store)
                       and x.id == expression.id for x in ast.walk(scope))):
            raise SourceError("包装参数具有额外用途或被覆盖")
        parameter = expression.id
        index = names.index(parameter) if parameter in names else None
        inner = scope
        frame = frame.f_back
    raise SourceError("未追到工程内的半径来源")
