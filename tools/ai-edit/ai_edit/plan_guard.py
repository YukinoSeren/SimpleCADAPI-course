"""Broker-side proof for old -> equivalent. Never execute the model or the worker."""
from __future__ import annotations

import ast
from hashlib import sha256
import math

from .provenance.syntax import require_global_table
from .provenance.overrides import override_edits

_MEMBERS = "_sca_members"
_OVERRIDES = "_sca_radius_mm"
_LOCAL = (
    "_sca_radius_mm = {}",
    "_sca_keys = [_sca_member for _sca_member, _sca_point in _sca_members]",
    "if len(set(_sca_keys)) != len(_sca_keys) or not set(_sca_radius_mm).issubset(_sca_keys):",
    '    raise ValueError("孔组成员重复或覆盖目标已删除")',
)


def _require(condition):
    if not condition:
        raise ValueError("等价重构超出已核实的孔组模板")


def _one(values):
    matches = list(values)
    _require(len(matches) == 1)
    return matches[0]


def _assign(scope, name):
    return _one(n for n in scope.body if isinstance(n, ast.Assign) and len(n.targets) == 1
                and isinstance(n.targets[0], ast.Name) and n.targets[0].id == name)


class _Source:
    """Address only actual syntax nodes of the immutable original, never supplied spans."""

    def __init__(self, text):
        self.tree = ast.parse(text)
        self.raw = text.encode()
        self.digest = sha256(self.raw).hexdigest()
        self.starts = [0, *(i + 1 for i, c in enumerate(self.raw) if c == 10)]
        self.eol = "\r\n" if b"\r\n" in self.raw else "\n"

    def bounds(self, node):
        return (self.starts[node.lineno - 1] + node.col_offset,
                self.starts[node.end_lineno - 1] + node.end_col_offset)

    def text(self, node):
        start, end = self.bounds(node)
        return self.raw[start:end].decode()

    def record(self, node):
        return dict(kind=type(node).__name__, line=node.lineno, endLine=node.end_lineno,
                    utf8Column=node.col_offset, endUtf8Column=node.end_col_offset,
                    sha256=sha256(self.text(node).encode()).hexdigest())

    def compare(self, edits, equivalent):
        expected, cursor = [], 0
        for start, end, replacement in sorted(edits):
            _require(cursor <= start <= end <= len(self.raw))
            expected.extend((self.raw[cursor:start], replacement.encode()))
            cursor = end
        expected.append(self.raw[cursor:])
        # Exact equality also preserves comments, encoding declarations and CRLF.
        _require(b"".join(expected) == equivalent.encode())
        ast.parse(equivalent)


def _validate(old, equivalent, b):
    src = _Source(old)
    site = b["chain"][-1]
    _require(b["level"] == "L2" and b["memberTable"] == _MEMBERS and b["overrideName"] == _OVERRIDES)
    _require(src.digest == b["originalSha256"] == site["fileSha256"] and b["path"] == site["path"])
    _require(sha256(equivalent.encode()).hexdigest() == b["equivalentSha256"])
    scope = _one(n for n in src.tree.body if isinstance(n, ast.FunctionDef)
                 and n.name == b["scope"] == site["scope"])
    stmt = _one(n for n in scope.body if isinstance(n, ast.Assign) and isinstance(n.value, ast.ListComp)
                and isinstance(n.value.elt, ast.Call) and src.record(n.value.elt) == site["call"])
    call = stmt.value.elt
    radius = _one(arg for arg in [*call.args, *(k.value for k in call.keywords)]
                  if src.record(arg) == site["expression"])
    loop = _one(stmt.value.generators)
    _require(not loop.is_async and not loop.ifs and isinstance(loop.iter, ast.Name)
             and loop.iter.id == b["shared"] and isinstance(loop.target, ast.Tuple))
    table = _assign(src.tree, loop.iter.id)
    require_global_table(old, scope, loop.iter.id)
    _require(src.record(table) == b["table"] and isinstance(table.value, ast.Tuple))
    named = loop.iter.id == _MEMBERS
    edits = []
    records = {}
    for item in table.value.elts:
        _require(isinstance(item, ast.Tuple) and len(item.elts) == 2)
        if named:
            key, point = ast.literal_eval(item)
        else:
            point = ast.literal_eval(item)
            bounds = src.bounds(item)
            key = "H_" + sha256((src.digest + str(bounds)).encode()).hexdigest()[:12]
            edits.append((*bounds, f"({key!r}, {src.text(item)})"))
        _require(type(key) is str and key and key not in records and type(point) is tuple and len(point) == 2
                 and all(type(v) in (float, int) and math.isfinite(v) for v in point))
        records[key] = point
    _require(len(records) == len(set(records.values())) == len(b["members"]) == b["callCount"])
    _require([{"key": key, "pointMm": list(point)} for key, point in records.items()]
             == [{"key": row["key"], "pointMm": row["pointMm"]} for row in b["members"]])
    _require(records[b["memberKey"]] == tuple(b["tool"]["bottom_face_center"][:2]))

    if named:
        # Subsequent edits have no equivalence rewrite. The only mutable value
        # belongs to the already-existing local radius dictionary.
        overrides = _assign(scope, _OVERRIDES).value
        _require(isinstance(overrides, ast.Dict) and b["writeSet"] == [src.record(overrides)])
        _require(isinstance(radius, ast.Call) and isinstance(radius.func, ast.Attribute)
                 and isinstance(radius.func.value, ast.Name) and radius.func.value.id == _OVERRIDES
                 and radius.func.attr == "get" and len(radius.args) == 2 and not radius.keywords
                 and isinstance(radius.args[0], ast.Name) and radius.args[0].id == "_sca_member")
        _require(old == equivalent)
        return

    _require(b["writeSet"] == [src.record(table), src.record(stmt.value)])
    _require(len(loop.target.elts) == 2 and all(isinstance(x, ast.Name) for x in loop.target.elts))
    default = _assign(scope, radius.id).value if isinstance(radius, ast.Name) else radius
    _require(isinstance(default, ast.Constant) and type(default.value) in (float, int)
             and default.value == b["tool"]["radius"] and src.record(default) == b["origin"])
    _require(all(row["radiusMm"] == default.value for row in b["members"]))
    _require(not any(isinstance(n, ast.Name) and n.id in {
        _MEMBERS, _OVERRIDES, "_sca_point", "_sca_keys", "_sca_member"} for n in ast.walk(src.tree)))
    start = src.starts[stmt.lineno - 1]
    prefix = src.raw[start:src.bounds(stmt)[0]].decode()
    indent = prefix[:len(prefix) - len(prefix.lstrip(" \t"))]
    _require(bool(indent))
    public = f"{loop.iter.id} = tuple(_sca_point for _sca_member, _sca_point in _sca_members)"
    _require(b["sharedInterface"] == public)
    insert = src.starts[table.end_lineno]
    edits.extend([
        (*src.bounds(table.targets[0]), _MEMBERS),
        (insert, insert, public + src.eol),
        (start, start, "".join(indent + line + src.eol for line in _LOCAL)),
        (*src.bounds(loop.target), f"_sca_member, ({src.text(loop.target)})"),
        (*src.bounds(loop.iter), _MEMBERS),
        (*src.bounds(radius), f"_sca_radius_mm.get(_sca_member, {src.text(radius)})"),
    ])
    src.compare(edits, equivalent)


def validate_equivalent(old: str, equivalent: str, binding: dict) -> None:
    """Reject edits outside the single trusted template, including harmless ones."""
    try:
        _validate(old, equivalent, binding)
    except (KeyError, IndexError, TypeError, AttributeError, SyntaxError, OverflowError, RecursionError) as exc:
        raise ValueError("无法核实等价重构的源码和成员证据") from exc


def validate_candidate(equivalent: str, candidate: str, member: str, radius: float) -> None:
    """Derive the only allowed byte edits from the checked equivalence text."""
    src = _Source(equivalent)
    table = _one(n.value for n in ast.walk(src.tree)
                 if isinstance(n, ast.Assign) and len(n.targets) == 1
                 and isinstance(n.targets[0], ast.Name) and n.targets[0].id == _OVERRIDES)
    edits = override_edits(src.raw, table, member, radius)
    src.compare(edits, candidate)
