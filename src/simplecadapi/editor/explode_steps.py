"""Step-by-step explode plans: strict validation and expansion into per-step leaf offsets.

A plan (``<stem>.explode.json`` next to a notebook) lists the steps that move parts of an assembly away for viewing.
Each move names an occurrence by its component path below the assembly root and gives its display offset as an
absolute translation in root CAD axes, millimetres.  The offsets are display only: the real assembly, its queries,
constraints and exports never see them.

Step semantics (design: docs/designs/zxr.md, section 3.3):

* a step keeps every target of the previous step that it does not mention;
* a move sets the target of its path, replacing an earlier value of the same path;
* a zero translation clears the target of its path;
* the offset of a leaf at a step is the sum of the targets of the leaf and of every prefix of its path, added from
  the root down, so a moved parent carries its children and a child can add its own move on top.

This module is pure: it decodes bytes that a caller has already read (bounded to :data:`MAX_DOCUMENT_BYTES`), checks
them against the assembly occurrence tree, and returns an immutable expanded plan.  Reading the file safely inside
the workspace and publishing the result belong to the editor server.
"""

from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

FORMAT = "simplecadapi.explode"
VERSION = 1
RESOLVED_FORMAT = "simplecadapi.explode.resolved"
RESOLVED_VERSION = 1

MAX_DOCUMENT_BYTES = 256 * 1024
MAX_PATH_DEPTH = 16
MAX_SEGMENT_BYTES = 128
MAX_STEPS = 100
MAX_MOVES_PER_STEP = 1000
MAX_ID_BYTES = 128
MAX_LABEL_CHARS = 200
MAX_DESCRIPTION_CHARS = 2000
MAX_STEP_LEAF_OUTPUTS = 200_000
MAX_AFFECTED_LEAVES = 10_000
MAX_TRANSLATION_MM = 1e6
BOUNDS_FACTOR = 10.0

Vec3 = tuple[float, float, float]
Path = tuple[str, ...]

_ZERO: Vec3 = (0.0, 0.0, 0.0)
_TOP_KEYS = {"format", "version", "assemblyId", "steps"}
_STEP_KEYS = {"id", "label", "description", "moves"}
_STEP_REQUIRED = {"id", "label", "moves"}
_MOVE_KEYS = {"path", "translationMm"}


class ExplodePlanError(ValueError):
    """A plan that cannot be used.  ``step_index`` / ``step_id`` / ``path`` locate the cause when it has one place."""

    def __init__(
        self,
        message: str,
        *,
        code: str,
        step_index: int | None = None,
        step_id: str | None = None,
        path: Path | None = None,
    ) -> None:
        where = []
        if step_index is not None:
            where.append(f"step {step_index + 1}" + (f" ({step_id!r})" if step_id is not None else ""))
        if path is not None:
            where.append("path " + "/".join(path))
        super().__init__(f"{', '.join(where)}: {message}" if where else message)
        self.code = code
        self.step_index = step_index
        self.step_id = step_id
        self.path = path


# -- the document ---------------------------------------------------------------------


@dataclass(frozen=True)
class ExplodeMove:
    path: Path
    translation_mm: Vec3


@dataclass(frozen=True)
class ExplodeStep:
    id: str
    label: str
    description: str | None
    moves: tuple[ExplodeMove, ...]


@dataclass(frozen=True)
class ExplodePlan:
    """A plan whose structure is valid; it is not yet checked against an assembly."""

    assembly_id: str
    steps: tuple[ExplodeStep, ...]

    def canonical_json(self) -> str:
        """The plan in one canonical spelling (sorted keys, numbers as floats), for its revision digest."""
        document = {
            "format": FORMAT,
            "version": VERSION,
            "assemblyId": self.assembly_id,
            "steps": [
                {
                    "id": step.id,
                    "label": step.label,
                    **({"description": step.description} if step.description is not None else {}),
                    "moves": [
                        {"path": list(move.path), "translationMm": [float(c) for c in move.translation_mm]}
                        for move in step.moves
                    ],
                }
                for step in self.steps
            ],
        }
        return json.dumps(document, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)

    @property
    def revision(self) -> str:
        return "sha256:" + hashlib.sha256(self.canonical_json().encode("utf-8")).hexdigest()


def _reject_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ExplodePlanError(f"duplicate JSON key {key!r}", code="duplicate-key")
        result[key] = value
    return result


def _reject_constant(name: str) -> Any:
    raise ExplodePlanError(f"{name} is not a number a plan accepts", code="non-finite")


def decode_plan_document(data: bytes) -> Any:
    """The JSON value of a plan file's bytes: at most :data:`MAX_DOCUMENT_BYTES`, UTF-8, no duplicate keys, no NaN."""
    if not isinstance(data, (bytes, bytearray, memoryview)):
        raise TypeError("a plan document is bytes")
    data = bytes(data)
    if len(data) > MAX_DOCUMENT_BYTES:
        raise ExplodePlanError(f"the plan is larger than {MAX_DOCUMENT_BYTES} bytes", code="too-large")
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as error:
        raise ExplodePlanError(f"the plan is not UTF-8 ({error.reason} at byte {error.start})", code="not-utf8") from None
    if text.startswith("\ufeff"):
        raise ExplodePlanError("the plan starts with a byte order mark", code="not-utf8")
    try:
        return json.loads(text, object_pairs_hook=_reject_duplicate_keys, parse_constant=_reject_constant)
    except json.JSONDecodeError as error:
        raise ExplodePlanError(f"the plan is not JSON ({error.msg}, line {error.lineno})", code="not-json") from None


def _check_keys(value: Mapping[str, Any], allowed: set[str], required: set[str], what: str, **where: Any) -> None:
    unknown = sorted(set(value) - allowed)
    if unknown:
        raise ExplodePlanError(f"{what} has unknown field(s) {', '.join(map(repr, unknown))}", code="unknown-field", **where)
    missing = sorted(required - set(value))
    if missing:
        raise ExplodePlanError(f"{what} lacks field(s) {', '.join(map(repr, missing))}", code="missing-field", **where)


def _utf8_length(value: str, what: str, **where: Any) -> int:
    try:
        return len(value.encode("utf-8"))
    except UnicodeEncodeError:  # JSON allows a lone surrogate escape such as "\ud800"
        raise ExplodePlanError(f"{what} is not valid Unicode text", code="bad-text", **where) from None


def _identifier(value: Any, what: str, **where: Any) -> str:
    if not isinstance(value, str) or not value:
        raise ExplodePlanError(f"{what} must be a non-empty string", code="bad-type", **where)
    if _utf8_length(value, what, **where) > MAX_ID_BYTES:
        raise ExplodePlanError(f"{what} is longer than {MAX_ID_BYTES} bytes", code="too-long", **where)
    return value


def _text(value: Any, what: str, limit: int, *, allow_empty: bool, **where: Any) -> str:
    if not isinstance(value, str) or (not allow_empty and not value.strip()):
        raise ExplodePlanError(f"{what} must be a {'' if allow_empty else 'non-empty '}string", code="bad-type", **where)
    _utf8_length(value, what, **where)
    if len(value) > limit:
        raise ExplodePlanError(f"{what} is longer than {limit} characters", code="too-long", **where)
    return value


def _path(value: Any, **where: Any) -> Path:
    if not isinstance(value, list) or not value:
        raise ExplodePlanError("a move path must be a non-empty array of component ids", code="bad-path", **where)
    if len(value) > MAX_PATH_DEPTH:
        raise ExplodePlanError(f"a move path is deeper than {MAX_PATH_DEPTH}", code="bad-path", **where)
    for segment in value:
        if not isinstance(segment, str) or not segment:
            raise ExplodePlanError("a path segment must be a non-empty string", code="bad-path", **where)
        if _utf8_length(segment, "a path segment", **where) > MAX_SEGMENT_BYTES:
            raise ExplodePlanError(f"a path segment is longer than {MAX_SEGMENT_BYTES} bytes", code="bad-path", **where)
    return tuple(value)


def _vector(value: Any, **where: Any) -> Vec3:
    if not isinstance(value, list) or len(value) != 3:
        raise ExplodePlanError("translationMm must be an array of three numbers", code="bad-vector", **where)
    result = []
    for component in value:
        # bool is an int subclass in Python: true/false are not numbers here
        if isinstance(component, bool) or not isinstance(component, (int, float)):
            raise ExplodePlanError("translationMm must be an array of three numbers", code="bad-vector", **where)
        try:
            number = float(component)
        except OverflowError:  # an integer literal too long for a float
            raise ExplodePlanError("translationMm is out of range", code="offset-too-large", **where) from None
        if not math.isfinite(number):
            raise ExplodePlanError("translationMm must be finite", code="non-finite", **where)
        result.append(number + 0.0)  # -0.0 -> 0.0, so equal offsets spell the same
    return (result[0], result[1], result[2])


def parse_plan(document: Any) -> ExplodePlan:
    """Check the structure of a decoded plan document (no assembly yet) and return it typed."""
    if not isinstance(document, dict):
        raise ExplodePlanError("a plan is a JSON object", code="bad-type")
    _check_keys(document, _TOP_KEYS, _TOP_KEYS, "the plan")
    if document["format"] != FORMAT:
        raise ExplodePlanError(f"format must be {FORMAT!r}", code="bad-format")
    version = document["version"]
    if isinstance(version, bool) or not isinstance(version, int) or version != VERSION:
        raise ExplodePlanError(f"version {version!r} is not supported (expected {VERSION})", code="bad-version")
    assembly_id = _identifier(document["assemblyId"], "assemblyId")
    raw_steps = document["steps"]
    if not isinstance(raw_steps, list) or not raw_steps:
        raise ExplodePlanError("steps must be a non-empty array", code="bad-type")
    if len(raw_steps) > MAX_STEPS:
        raise ExplodePlanError(f"a plan has at most {MAX_STEPS} steps", code="too-many-steps")

    steps: list[ExplodeStep] = []
    seen_ids: set[str] = set()
    for index, raw in enumerate(raw_steps):
        where: dict[str, Any] = {"step_index": index}
        if not isinstance(raw, dict):
            raise ExplodePlanError("a step is a JSON object", code="bad-type", **where)
        if isinstance(raw.get("id"), str):
            where["step_id"] = raw["id"]
        _check_keys(raw, _STEP_KEYS, _STEP_REQUIRED, "the step", **where)
        step_id = _identifier(raw["id"], "a step id", **where)
        if step_id in seen_ids:
            raise ExplodePlanError("the step id is used twice", code="duplicate-step", **where)
        seen_ids.add(step_id)
        label = _text(raw["label"], "label", MAX_LABEL_CHARS, allow_empty=False, **where)
        description = None
        if "description" in raw:
            description = _text(raw["description"], "description", MAX_DESCRIPTION_CHARS, allow_empty=True, **where)
        raw_moves = raw["moves"]
        if not isinstance(raw_moves, list) or not raw_moves:
            raise ExplodePlanError("moves must be a non-empty array", code="bad-type", **where)
        if len(raw_moves) > MAX_MOVES_PER_STEP:
            raise ExplodePlanError(f"a step has at most {MAX_MOVES_PER_STEP} moves", code="too-many-moves", **where)
        moves: list[ExplodeMove] = []
        targets: set[Path] = set()
        for raw_move in raw_moves:
            if not isinstance(raw_move, dict):
                raise ExplodePlanError("a move is a JSON object", code="bad-type", **where)
            _check_keys(raw_move, _MOVE_KEYS, _MOVE_KEYS, "the move", **where)
            path = _path(raw_move["path"], **where)
            if path in targets:
                raise ExplodePlanError("the step moves this path twice", code="duplicate-target", path=path, **where)
            targets.add(path)
            moves.append(ExplodeMove(path, _vector(raw_move["translationMm"], path=path, **where)))
        steps.append(ExplodeStep(step_id, label, description, tuple(moves)))
    return ExplodePlan(assembly_id, tuple(steps))


# -- the assembly occurrence tree ----------------------------------------------------


@dataclass(frozen=True)
class AssemblyTree:
    """The occurrences of an assembly as component paths below its root.

    ``leaves`` are the drawn parts (in the order the viewer lists them); every prefix of a leaf path is an occurrence
    of a sub-assembly.  ``diagonal_mm`` is the diagonal of the assembled bounding box, which bounds the offsets.
    """

    root_id: str
    leaves: tuple[Path, ...]
    diagonal_mm: float

    def __post_init__(self) -> None:
        if not isinstance(self.root_id, str) or not self.root_id:
            raise ValueError("an assembly tree needs a root id")
        if not self.leaves:
            raise ValueError("an assembly tree needs at least one leaf")
        if not math.isfinite(self.diagonal_mm) or self.diagonal_mm < 0:
            raise ValueError("diagonal_mm must be a finite, non-negative number")
        seen = set(self.leaves)
        if len(seen) != len(self.leaves):
            raise ValueError("an assembly tree lists a leaf twice")
        for leaf in self.leaves:
            if not leaf or not all(isinstance(segment, str) and segment for segment in leaf):
                raise ValueError(f"bad leaf path {leaf!r}")
            for depth in range(1, len(leaf)):
                if leaf[:depth] in seen:
                    raise ValueError(f"leaf {'/'.join(leaf[:depth])} also has children")

    @property
    def offset_limit_mm(self) -> float:
        """The largest magnitude an input translation or a resulting leaf offset may have."""
        return min(MAX_TRANSLATION_MM, BOUNDS_FACTOR * max(self.diagonal_mm, 1.0))


def assembly_tree_from_product(product: Any, *, diagonal_mm: float) -> AssemblyTree:
    """The occurrence tree of an SDK ``Assembly`` (walked like the preview compiler walks it)."""
    leaves: list[Path] = []

    def visit(item: Any, path: Path) -> None:
        components = getattr(item, "components", None)
        if components is None:
            leaves.append(path)
            return
        for component in components:
            visit(component.item, path + (component.component_id,))

    root_id = getattr(product, "assembly_id", None)
    if root_id is None:
        raise ExplodePlanError("an explode plan applies to an assembly, not a single part", code="not-assembly")
    visit(product, ())
    if not leaves:
        raise ExplodePlanError("the assembly has no parts", code="not-assembly")
    return AssemblyTree(root_id, tuple(leaves), float(diagonal_mm))


# -- expansion -------------------------------------------------------------------------


@dataclass(frozen=True)
class ResolvedStep:
    id: str
    label: str
    description: str | None
    offsets_mm: tuple[Vec3, ...]
    """One offset per leaf of :attr:`ResolvedPlan.leaves`, in the same order."""


@dataclass(frozen=True)
class ResolvedPlan:
    """A plan checked against one assembly: the absolute offset of every affected leaf at every step.

    Step 0 (the assembled pose) is implicit: every offset is zero.  Leaves no step moves are not listed.
    """

    assembly_id: str
    plan_revision: str
    leaves: tuple[Path, ...]
    steps: tuple[ResolvedStep, ...]

    def offsets_at(self, step: int) -> dict[Path, Vec3]:
        """The offset of each affected leaf after *step* steps (0 = assembled)."""
        if not 0 <= step <= len(self.steps):
            raise IndexError(f"step {step} is outside 0..{len(self.steps)}")
        if step == 0:
            return {leaf: _ZERO for leaf in self.leaves}
        return dict(zip(self.leaves, self.steps[step - 1].offsets_mm))

    def to_wire(self) -> dict[str, Any]:
        """The JSON form the viewer reads (``editor-web/src/lib/explode-steps.ts``)."""
        return {
            "format": RESOLVED_FORMAT,
            "version": RESOLVED_VERSION,
            "assemblyId": self.assembly_id,
            "planRevision": self.plan_revision,
            "leaves": [list(leaf) for leaf in self.leaves],
            "steps": [
                {
                    "id": step.id,
                    "label": step.label,
                    **({"description": step.description} if step.description is not None else {}),
                    "offsetsMm": [list(offset) for offset in step.offsets_mm],
                }
                for step in self.steps
            ],
        }


def _norm(v: Vec3) -> float:
    return math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])


def _leaves_under(tree: AssemblyTree) -> dict[Path, tuple[int, ...]]:
    """Every occurrence path (sub-assembly or leaf) -> the indices of the leaves below it, in tree order."""
    under: dict[Path, list[int]] = {}
    for index, leaf in enumerate(tree.leaves):
        for depth in range(1, len(leaf) + 1):
            under.setdefault(leaf[:depth], []).append(index)
    return {path: tuple(indices) for path, indices in under.items()}


def resolve_plan(plan: ExplodePlan, tree: AssemblyTree) -> ResolvedPlan:
    """Check *plan* against *tree* and expand it into absolute per-step leaf offsets.

    Every leaf offset is recomputed from the step's targets (never by adding deltas), so stepping, going back and
    resetting cannot drift.  The whole plan is rejected when any limit is exceeded; nothing partial is returned.
    The output is dense (every affected leaf at every step), so :data:`MAX_STEP_LEAF_OUTPUTS` also bounds the number
    of leaf recomputations.
    """
    if plan.assembly_id != tree.root_id:
        raise ExplodePlanError(
            f"the plan is for assembly {plan.assembly_id!r}, the notebook shows {tree.root_id!r}", code="wrong-assembly"
        )
    under = _leaves_under(tree)
    limit = tree.offset_limit_mm

    # pass 1: every path exists, every input is within the limit, and the affected leaf set is bounded
    affected: set[int] = set()
    for index, step in enumerate(plan.steps):
        for move in step.moves:
            where = {"step_index": index, "step_id": step.id, "path": move.path}
            indices = under.get(move.path)
            if indices is None:
                raise ExplodePlanError("no occurrence of the assembly has this path", code="unknown-path", **where)
            if _norm(move.translation_mm) > limit:
                raise ExplodePlanError(
                    f"the translation is longer than the limit {limit:g} mm", code="offset-too-large", **where
                )
            affected.update(indices)
            if len(affected) > MAX_AFFECTED_LEAVES:
                raise ExplodePlanError(
                    f"the plan moves more than {MAX_AFFECTED_LEAVES} parts", code="too-many-leaves", **where
                )
    leaf_order = sorted(affected)
    column = {leaf_index: position for position, leaf_index in enumerate(leaf_order)}
    if len(plan.steps) * len(leaf_order) > MAX_STEP_LEAF_OUTPUTS:
        raise ExplodePlanError(
            f"the plan expands to more than {MAX_STEP_LEAF_OUTPUTS} step offsets", code="too-many-outputs"
        )

    # pass 2: carry the targets forward and recompute only the leaves below a changed path
    targets: dict[Path, Vec3] = {}
    current: list[Vec3] = [_ZERO] * len(leaf_order)
    resolved: list[ResolvedStep] = []
    for index, step in enumerate(plan.steps):
        touched: set[int] = set()
        for move in step.moves:
            if move.translation_mm == _ZERO:
                targets.pop(move.path, None)
            else:
                targets[move.path] = move.translation_mm
            touched.update(under[move.path])
        for leaf_index in sorted(touched):
            leaf = tree.leaves[leaf_index]
            x = y = z = 0.0
            for depth in range(1, len(leaf) + 1):  # root down: one fixed order, one result
                target = targets.get(leaf[:depth])
                if target is not None:
                    x += target[0]
                    y += target[1]
                    z += target[2]
            offset = (x + 0.0, y + 0.0, z + 0.0)
            magnitude = _norm(offset)
            if not math.isfinite(magnitude) or magnitude > limit:
                raise ExplodePlanError(
                    f"the summed offset of this part is longer than the limit {limit:g} mm",
                    code="offset-too-large", step_index=index, step_id=step.id, path=leaf,
                )
            current[column[leaf_index]] = offset
        resolved.append(ResolvedStep(step.id, step.label, step.description, tuple(current)))

    return ResolvedPlan(
        assembly_id=plan.assembly_id,
        plan_revision=plan.revision,
        leaves=tuple(tree.leaves[i] for i in leaf_order),
        steps=tuple(resolved),
    )


def load_plan(data: bytes, tree: AssemblyTree) -> ResolvedPlan:
    """Decode, validate and expand plan bytes in one call."""
    return resolve_plan(parse_plan(decode_plan_document(data)), tree)

