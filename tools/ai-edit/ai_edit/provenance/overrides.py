"""Minimal byte edits for one existing or newly inserted hole override."""
from __future__ import annotations

import ast
import codecs
import io
import math
import tokenize

from .syntax import SourceError


def override_edits(raw: bytes, table: ast.Dict, member: str, radius: float):
    if (not isinstance(table, ast.Dict) or not isinstance(member, str) or not member
            or type(radius) not in (int, float) or not math.isfinite(radius) or radius <= 0):
        raise SourceError("成员覆盖参数无效")
    values = ast.literal_eval(table)
    if (len(values) != len(table.keys) or not all(isinstance(k, str) and k for k in values)
            or not all(type(v) in (int, float) and math.isfinite(v) and v > 0 for v in values.values())):
        raise SourceError("成员覆盖必须是无重复键的正数表")

    starts = [len(codecs.BOM_UTF8) if raw.startswith(codecs.BOM_UTF8) else 0]
    starts.extend(i + 1 for i, c in enumerate(raw) if c == 10)
    if member in values:
        value = table.values[list(values).index(member)]
        if not isinstance(value, ast.Constant):
            raise SourceError("已有覆盖必须是直接数值")
        return [(starts[value.lineno - 1] + value.col_offset,
                 starts[value.end_lineno - 1] + value.end_col_offset, repr(radius))]

    # Only add the new pair and a missing comma. Do not serialize the old dict:
    # comments, number spellings, quoting, member order and line endings matter.
    begin = starts[table.lineno - 1] + table.col_offset
    close = starts[table.end_lineno - 1] + table.end_col_offset - 1
    fragment = raw[begin:close + 1].decode()
    tokens = [t for t in tokenize.generate_tokens(io.StringIO(fragment).readline)
              if t.type not in (tokenize.COMMENT, tokenize.NL, tokenize.NEWLINE, tokenize.ENDMARKER)]
    if len(tokens) < 2 or tokens[0].string != "{" or tokens[-1].string != "}":
        raise SourceError("覆盖表边界不可证明")
    last = tokens[-2]
    line, column = last.end
    # tokenize counts characters, while AST and the patch use UTF-8 bytes.
    rows = fragment.split("\n")
    offset = begin + len(("\n".join(rows[:line - 1] + [rows[line - 1][:column]])).encode())
    entry = f"{member!r}: {radius!r}"
    comma = last.string == ","
    closing_line = starts[table.end_lineno - 1]
    before_close = raw[closing_line:close]
    if table.lineno != table.end_lineno and not before_close.strip():
        indent = before_close + b"    "
        if table.keys:
            first = table.keys[0]
            prefix = raw[starts[first.lineno - 1]:starts[first.lineno - 1] + first.col_offset]
            if not prefix.strip():
                indent = prefix
        eol = "\r\n" if raw[closing_line - 2:closing_line] == b"\r\n" else "\n"
        edits = [(closing_line, closing_line, indent.decode() + entry + "," + eol)]
        if values and not comma:
            edits.append((offset, offset, ","))
        return edits
    if values:
        entry = " " + entry + "," if comma else ", " + entry
    return [(offset, offset, entry)]
