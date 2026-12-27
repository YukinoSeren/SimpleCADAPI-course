"""The product of a notebook running in an editor's marimo kernel.

Headless, :func:`~.runner.run_notebook` runs the cells and projects the
product.  In the editor marimo runs them, reactively, and keeps their
values in the kernel; :func:`live_package` projects the product from
those.  Same executor, same projection, same package: a notebook gives the
same product wherever it runs.

The editor's bridge calls :func:`publish_live` from a snippet it executes
in the kernel once the cells have settled.

A cell that fails leaves no values, and the cells after it that read them do
not run: the product is not made.  The preview then shows what the notebook
does have, the model as it is before the failing step, and says so
(:func:`preview_product`): a changed parameter that breaks a feature shows the
body that feature was applied to, not the last model that built.
"""

from __future__ import annotations

import json
import math
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import OrderedDict
from dataclasses import dataclass
from collections.abc import Iterable, Mapping, Set as AbstractSet
from typing import Any

from ..artifacts.assembly_io import attached_definition
from ..product.packages import build_product_package, encode_product_package
from .._cpp import Face, Shell, Var
from ..scene.preview import (
    BindingError,
    BoundEntity,
    BoundOccurrence,
    PreviewScene,
    SceneBinding,
    add_surfaces,
    bind_scene,
    compile_open_bodies,
    compile_preview,
    encode_preview,
    entity_info,
    refine_preview,
)
from ._marimo import safe_get_context
from .cells import NotebookCells
from .config import NotebookConfig, read_notebook_config
from .executor import finish_kernel_cache
from .projection import (
    NoProductYetError,
    OpenBodies,
    Product,
    ProductNotFoundError,
    SeveralOpenBodiesError,
    find_product,
    loose_solids,
    open_bodies,
    product_reads,
    project_product,
)
from .workspace import features_in_cell

PACKAGE_MEDIA_TYPE = "application/vnd.simplecad.scadpkg"
PREVIEW_MEDIA_TYPE = "application/vnd.simplecad.preview"


class LiveUnavailableError(RuntimeError):
    """No SimpleCAD notebook is running in this kernel."""


@dataclass(frozen=True)
class LivePackage:
    data: bytes
    """The ``.scadpkg``."""
    definition_id: str
    definition_kind: str
    content_hash: str


def live_package(*, validate: bool = False) -> LivePackage:
    """Project the running notebook's product and package it.

    Call from inside the marimo kernel.  Raises :class:`LiveUnavailableError`
    outside one, and :class:`~.projection.ProductNotFoundError` while no
    cell has produced the product yet, or a cell it is built from failed.  ``validate``
    runs the package's full contract validation; the live path skips it.
    """

    scope = live_scope()
    config = scope.config
    finish_kernel_cache(config)  # the product is modified below: let the cache finish pickling it
    found, partial = preview_product(
        config, scope.cells, scope.values, failed=scope.failed, skipped=scope.skipped, lost_reads=scope.lost_reads
    )
    if partial is not None:
        # a package is the whole product: the model before a failing step is only previewed
        first = scope.failed[0]
        raise ProductNotFoundError(
            f"{config.path.name}: {first.name} failed ({first.error or first.status}); fix it to make the product"
        )
    product = project_product(
        found,
        config=config,
        cells=NotebookCells(config.path, list(scope.ordered)),
        values=scope.values.values(),
    )
    definition = attached_definition(product)
    # project_product attaches one to every product it returns.
    assert definition is not None
    package = build_product_package(definition, validate=validate)
    return LivePackage(
        data=encode_product_package(package),
        definition_id=definition.definition_id,
        definition_kind=definition.definition_kind,
        content_hash=definition.content_hash,
    )


_last_preview: PreviewScene | None = None
"""The scene last previewed in this kernel: what :func:`preview_entity_info` answers about."""

last_timings: dict[str, float] = {}
"""Milliseconds the last :func:`live_preview` / :func:`publish_preview` spent: ``compile_ms``, ``encode_ms``, ``post_ms``."""


_FAILED = frozenset({"exception", "interrupted", "marimo-error"})
"""The marimo run states of a cell that did not finish: it raised, was stopped, or could not run (a syntax error, a name
defined twice)."""


@dataclass(frozen=True)
class FailedCell:
    """A cell of the notebook that did not finish, as a preview reports it."""

    cell_id: str
    name: str
    """The feature the cell makes (its ``# ---- feature:`` header), else the cell's name, else what it defines."""
    status: str
    """marimo's run state: ``exception``, ``interrupted`` or ``marimo-error``."""
    error: str
    """``Type: message`` (cut short), empty when marimo kept no exception."""

    def to_dict(self) -> dict[str, str]:
        return {"cell": self.cell_id, "name": self.name, "status": self.status, "error": self.error}


@dataclass(frozen=True)
class LiveScope:
    """The values of the running notebook that a preview can be made from.

    The cells that failed, and every cell downstream of one, are left out: in lazy mode marimo does not clear the values a
    blocked descendant made in an earlier run, and a failed cell may have bound some names before it raised.
    """

    config: NotebookConfig
    cells: list[Any]
    """The marimo cells that are left (not failed, not downstream of a failed cell)."""
    values: dict[str, object]
    """Their top-level values."""
    failed: tuple[FailedCell, ...] = ()
    """The cells that failed and are downstream of no other failed cell (the failing steps), in notebook order."""
    skipped: tuple[str, ...] = ()
    """The ids of the cells left out because a cell upstream of them failed."""
    lost_reads: frozenset[str] = frozenset()
    """The names the failed and skipped cells read: what they would have built on."""
    ordered: tuple[Any, ...] = ()
    """Every marimo cell of the notebook (the source positions of a projection are looked up in all of them)."""


def _cell_name(cell: Any) -> str:
    found = features_in_cell(getattr(cell, "code", "") or "")
    if found:
        return found[0].slug
    name = getattr(cell, "name", "") or ""
    if name and name != "_":
        return name
    defs = sorted(name for name in getattr(cell, "defs", ()) if not name.startswith("_"))
    return ", ".join(defs) if defs else f"cell {cell.cell_id}"


def _cell_error(cell: Any) -> str:
    """``Type: message`` of the exception a failed cell raised, short: an SDK error by its operation and what happened."""

    error = getattr(cell, "exception", None)
    if error is None:
        return ""
    text = ""
    try:
        details = error.to_dict() if callable(getattr(error, "to_dict", None)) else None
    except Exception:  # noqa: BLE001 - the message is a courtesy, never a second failure
        details = None
    if isinstance(details, dict) and details.get("what_happened"):
        operation = details.get("operation") or getattr(error, "operation", "")
        text = f"{operation}: {details['what_happened']}" if operation else str(details["what_happened"])
    else:
        text = next((line.strip() for line in str(error).splitlines() if line.strip()), "")
    text = " ".join(text.split())
    return f"{type(error).__name__}: {text}"[:400] if text else type(error).__name__


def live_scope() -> LiveScope:
    """The values the running notebook's cells hold, without the failed cells and those downstream of them.

    Call from inside the marimo kernel; raises :class:`LiveUnavailableError` outside one.
    """

    context = safe_get_context()
    if context is None or context.filename is None:
        raise LiveUnavailableError("not running inside a marimo kernel")
    config = read_notebook_config(context.filename)
    if config is None:
        raise LiveUnavailableError(
            f"{context.filename}: not a SimpleCAD notebook (no [tool.simplecadapi])"
        )
    graph = context.graph
    ordered = list(graph.cells.values())
    failed = [cell for cell in ordered if getattr(cell, "run_result_status", None) in _FAILED]
    lost: set[str] = set()
    for cell in failed:
        lost |= graph.descendants(cell.cell_id)
    roots = [cell for cell in failed if cell.cell_id not in lost]
    failed_ids = {cell.cell_id for cell in failed}
    lost |= failed_ids
    kept = [cell for cell in ordered if cell.cell_id not in lost]
    glbls = context.globals
    return LiveScope(
        config=config,
        cells=kept,
        values={name: glbls[name] for cell in kept for name in cell.defs if name in glbls},
        failed=tuple(
            FailedCell(cell.cell_id, _cell_name(cell), str(cell.run_result_status), _cell_error(cell)) for cell in roots
        ),
        skipped=tuple(cell.cell_id for cell in ordered if cell.cell_id in lost and cell.cell_id not in failed_ids),
        lost_reads=frozenset(name for cell in ordered if cell.cell_id in lost for name in cell.refs),
        ordered=tuple(ordered),
    )


def preview_product(
    config: NotebookConfig,
    cells: Iterable[Any],
    values: Mapping[str, object],
    *,
    failed: Iterable[FailedCell] = (),
    skipped: Iterable[str] = (),
    lost_reads: AbstractSet[str] = frozenset(),
) -> tuple[Product | OpenBodies, dict[str, Any] | None]:
    """The product to preview from *values* (the cells that are left, see :class:`LiveScope`), and whether it is partial.

    With no failed cell this is :func:`~.projection.find_product`.  With one, the product is found the same way among the
    values that are left, the cells read by the failed and skipped cells no longer counting: a part notebook's open bodies
    are then the bodies the failing feature was applied to, an assembly built up over cells is the assembly before the
    failing step.  The second item says what is shown (``None`` when the product is whole): ``{"failed": [...], "skipped":
    [cell ids], "shown": [names]}``.  A product no failed cell would have built on (an explicit product upstream of none of
    them) is whole.  Raises :class:`~.projection.ProductNotFoundError` when nothing is left to show, naming the failed cell.

    A part notebook that ends with several open solids and no cell making the Part of one of them has no product yet (a
    Part holds exactly one solid): what is shown is :class:`~.projection.OpenBodies`, the solids side by side.
    """

    failed = tuple(failed)
    cells = list(cells)
    read = product_reads(cells, values)
    try:
        product = find_product(config, values, read)
    except SeveralOpenBodiesError as error:
        # the model is the solids themselves: a tool and its target, shown before a cell makes the Part of one of them
        product = OpenBodies(config.id, loose_solids(values, error.names))
    except ProductNotFoundError as error:
        if not failed:
            raise
        first = failed[0]
        raise ProductNotFoundError(
            f"{config.path.name}: {first.name} failed ({first.error or first.status}); the cells before it make no model"
        ) from error
    if not failed:
        return product, None
    names = [name for name, value in values.items() if value is product or getattr(value, "value", None) is product]
    if names and not set(names) & lost_reads:
        return product, None
    return product, {
        "failed": [cell.to_dict() for cell in failed],
        "skipped": list(skipped),
        "shown": names or open_bodies(values, read),
    }


_last_partial: dict[str, Any] | None = None
"""What :func:`preview_product` said of the scene last previewed: ``None`` when it is the whole product."""


def open_surfaces(values: Mapping[str, object], read: AbstractSet[str]) -> dict[str, object]:
    """The public face and shell values no other cell reads: the surfaces a notebook has made and not yet used (sewn,
    filled into a solid, cut with)."""
    return {name: value for name, value in values.items() if not name.startswith("_") and name not in read and isinstance(value, (Face, Shell))}


def _live_scene() -> PreviewScene:
    """The preview scene of the running notebook's product (not yet encoded); partial when a cell failed."""

    global _last_preview, _last_partial
    started = time.perf_counter()
    scope = live_scope()
    try:
        product, partial = preview_product(
            scope.config,
            scope.cells,
            scope.values,
            failed=scope.failed,
            skipped=scope.skipped,
            lost_reads=scope.lost_reads,
        )
    except NoProductYetError:
        # no solid yet (only sketches, curves, workplanes): the model is empty, which is no fault
        product, partial = None, None
    if product is None:
        scene = PreviewScene(parts={}, nodes=[], solids={}, definitions={})
    elif isinstance(product, OpenBodies):
        scene = compile_open_bodies(product.part_id, product.bodies)
    else:
        scene = compile_preview(product)
    # the surfaces no later cell builds on (a loft, a patch, a shell sewn so far) are shown with the model
    add_surfaces(scene, open_surfaces(scope.values, product_reads(scope.cells, scope.values)))
    last_timings["compile_ms"] = round((time.perf_counter() - started) * 1000, 1)
    _last_preview, _last_partial = scene, partial
    return scene


def live_preview() -> tuple[bytes, PreviewScene]:
    """The preview of the running notebook's product, from the values in the kernel.

    Unlike :func:`live_package` this does not project the product onto a
    definition: it looks at the solids as they are, which takes a fraction of the
    time (see :mod:`simplecadapi.scene.preview`).
    """

    scene = _live_scene()
    encoded = time.perf_counter()
    data = encode_preview(scene)
    last_timings["encode_ms"] = round((time.perf_counter() - encoded) * 1000, 1)
    return data, scene


_posted: set[str] = set()
"""The part keys of the preview this kernel last posted: the server holds them (it keeps the parts of its latest model)."""


def _post(url: str, data: bytes, step: str, delta: bool, timeout: float) -> dict[str, Any] | None:
    """POST a preview; the server's JSON reply (``None`` when it sent none)."""
    headers = {"Content-Type": PREVIEW_MEDIA_TYPE, "X-Live-Step": step, "X-Preview-Delta": "1" if delta else "0"}
    if _last_partial is not None:
        # the scene is the model before a failing step: the server tells the pages with the model itself (ASCII JSON)
        headers["X-Preview-Partial"] = json.dumps(_last_partial)
    request = urllib.request.Request(url, data=data, headers=headers, method="POST")
    with urllib.request.urlopen(request, timeout=timeout) as response:
        body = response.read()
    try:
        reply = json.loads(body) if body else None
    except ValueError:
        return None
    return reply if isinstance(reply, dict) else None


def _server_words(error: urllib.error.HTTPError) -> str:
    """What the editor server said about a refused post (its JSON ``error``), else the HTTP status line."""

    try:
        said = json.loads(error.read()).get("error")
    except (OSError, ValueError, AttributeError):
        said = None
    return f"HTTP {error.code}: {said}" if said else str(error)


def _plain_parameter(value: Any) -> Any:
    """A parameter's effective value as plain data (a ``scad.var`` reports its default, as in E-02b)."""
    if isinstance(value, Var):
        return float(value.default)
    return value


def _effective_parameters(param_names: Iterable[str]) -> dict[str, float | int | bool] | None:
    """The values the running cells actually hold for *param_names*, or None when that cannot be proven.

    Read from the live kernel's globals, not from the saved-params file: a parameter change after the model cells ran
    must not replace the inputs that built the displayed model.
    """
    names = list(dict.fromkeys(str(name) for name in param_names))
    if not names:
        return {}
    try:
        scope = live_scope()
    except LiveUnavailableError:
        return None
    values: dict[str, float | int | bool] = {}
    for name in names:
        if name not in scope.values:
            return None
        value = _plain_parameter(scope.values[name])
        if isinstance(value, bool):
            values[name] = value
        elif isinstance(value, (int, float)) and not isinstance(value, complex):
            if isinstance(value, float) and not math.isfinite(value):
                return None
            values[name] = value
        else:
            return None
    return values


def _scene_model_digest(scene: PreviewScene) -> dict[str, Any] | None:
    """E-02b's model digest for the scene the kernel is publishing, or None when it cannot be formed.

    The occurrence paths are decoded from the percent-encoded occurrence keys, so names such as ``1id:1`` or names
    containing ``/`` compare with the raw component ids a fresh E-02b run records.
    """
    from ..artifacts.geometry_interface import geometry_interface_fingerprint

    occurrences: list[dict[str, Any]] = []
    definitions: dict[str, str] = {}
    root: str | None = None
    try:
        for node in scene.nodes:
            key = node.occurrence_key
            if node.kind == "assembly-occurrence":
                if not key:
                    return None
                parts = key.split("/")
                if len(parts) < 2 or parts[0] != "occ":
                    return None
                node_root = urllib.parse.unquote(parts[1])
                path = [urllib.parse.unquote(segment) for segment in parts[2:]]
                if not path:
                    return None
            elif node.kind == "part-root":
                if not key:
                    return None
                parts = key.split("/")
                if len(parts) != 2 or parts[0] != "part":
                    return None
                node_root = urllib.parse.unquote(parts[1])
                path = []
            else:
                continue  # loose surfaces/open bodies are not product occurrences in E-02b's digest
            if root is None:
                root = node_root
            elif root != node_root:
                return None
            solid = scene.solids.get(node.part_key)
            if solid is None:
                return None
            definition = node.definition_id
            fingerprint = geometry_interface_fingerprint(solid, tolerance_profile="simplecad-default")
            known = definitions.setdefault(definition, fingerprint)
            if known != fingerprint:
                return None
            placement = node.placement
            occurrences.append(
                {
                    "path": path,
                    "definition": definition,
                    "placement": {
                        "origin": [float(v) for v in placement.origin],
                        "x_axis": [float(v) for v in placement.x_axis],
                        "y_axis": [float(v) for v in placement.y_axis],
                        "z_axis": [float(v) for v in placement.z_axis],
                    },
                }
            )
    except Exception:  # noqa: BLE001 - a digest that cannot be formed is reported as missing, never guessed
        return None
    if root is None or not occurrences:
        return None
    return {"root": root, "occurrences": occurrences, "definitions": dict(sorted(definitions.items()))}


def publish_preview(url: str, *, step: str = "", timeout: float = 60.0, param_names: Iterable[str] = ()) -> dict[str, Any]:
    """:func:`live_preview`, then POST it to *url*; returns a short summary.

    When a cell failed the preview is of the model before it (see :func:`preview_product`): the post says so (its
    ``X-Preview-Partial`` header) and so does the summary (``partial``).  Only the parts the server does not hold are sent: it keeps the parts of the model it was last given, so after a
    joint angle changed nothing but the nodes travel.  When the server answers that it lacks a part (it was given
    another model meanwhile) the whole preview is sent.
    """

    global _posted
    scene = _live_scene()
    omit = _posted & scene.parts.keys()
    encoded = time.perf_counter()
    data = encode_preview(scene, omit)
    last_timings["encode_ms"] = round((time.perf_counter() - encoded) * 1000, 1)
    posted = time.perf_counter()
    try:
        try:
            reply = _post(url, data, step, bool(omit), timeout)
        except urllib.error.HTTPError as error:
            if error.code != 409:
                raise RuntimeError(f"publishing the preview to {url} failed: {_server_words(error)}") from error
            data = encode_preview(scene)  # the server lacks parts: send it all
            reply = _post(url, data, step, False, timeout)
    except (urllib.error.URLError, OSError) as error:
        _posted = set()
        raise RuntimeError(f"publishing the preview to {url} failed: {error}") from error
    _posted = set(scene.parts)
    last_timings["post_ms"] = round((time.perf_counter() - posted) * 1000, 1)
    summary: dict[str, Any] = {
        "nodes": len(scene.nodes),
        "parts": len(scene.parts),
        "bytes": len(data),
        **last_timings,
        "partial": _last_partial,
    }
    binding = _bind_accepted(scene, reply)
    if binding is not None:
        if binding.get("ok") is True:
            # The binding report carries the same-run evidence IA-05's revision gate checks: the live model digest
            # (geometry + placements) and the effective parameter values that actually built it.
            digest = _scene_model_digest(scene)
            if digest is not None:
                binding["model_digest"] = digest
            binding["effective_params"] = _effective_parameters(param_names)
        summary["binding"] = binding
    return summary


# -- the bindings of this kernel (E-02c) -----------------------------------------------
#
# When the server takes a complete model of a publish it asked for, it answers the POST with the binding it gave that
# model (``binding_id`` and the session it belongs to).  The kernel then binds the very scene it posted under that id
# (:func:`~simplecadapi.scene.preview.bind_scene`) and reports the binding in the publish's summary; the server confirms
# it (``ready``) or revokes it on that report.  A partial model, a model nobody asked for and an older kernel's POST get
# no binding id and nothing is bound.
#
# The kernel keeps the latest few bindings: the current one and those a query in flight may still name (the server
# refuses a query of anything but its current binding; a query that holds a binding object keeps reading it).

_KEEP_BINDINGS = 2
_bindings: OrderedDict[str, SceneBinding] = OrderedDict()
_bindings_lock = threading.Lock()


def _bind_accepted(scene: PreviewScene, reply: Mapping[str, Any] | None) -> dict[str, Any] | None:
    """Bind *scene* under the binding the server's *reply* gave it; the binding's summary (``None``: no binding)."""
    binding_id = reply.get("binding_id") if isinstance(reply, Mapping) else None
    if not isinstance(binding_id, str) or not binding_id:
        return None
    identity = {name: reply.get(name) for name in ("server_instance_id", "activation_epoch", "kernel_epoch")}  # type: ignore[union-attr]
    try:
        binding = bind_scene(scene, binding_id, identity)
    except Exception as error:  # noqa: BLE001 - a binding that cannot be made is reported, so the server revokes it
        first = str(error).splitlines()[0] if str(error) else ""
        return {"binding_id": binding_id, "ok": False, "problems": [f"{type(error).__name__}: {first}"[:300]]}
    with _bindings_lock:
        _bindings[binding_id] = binding
        _bindings.move_to_end(binding_id)
        while len(_bindings) > _KEEP_BINDINGS:
            _bindings.popitem(last=False)
    return binding.summary()


def bound_scene(binding_id: str) -> SceneBinding:
    """The binding *binding_id* this kernel made; :class:`~simplecadapi.scene.preview.BindingError` ``stale_model`` when
    it holds no such binding (an older one it let go, one of another kernel, one it was never given).

    The server checks a query's session and that *binding_id* is its current ready binding before it asks the kernel;
    this is the kernel's own check that it resolves on that binding and no other.
    """
    with _bindings_lock:
        binding = _bindings.get(binding_id)
    if binding is None:
        raise BindingError("stale_model", f"this kernel holds no binding {binding_id!r}")
    return binding


def resolve_occurrence(binding_id: str, occurrence_key: str) -> BoundOccurrence:
    """The instance *occurrence_key* of binding *binding_id*: its own raw body and native shape, and A_i (a section).

    Raises :class:`~simplecadapi.scene.preview.BindingError` with the contract's ``error_code``.
    """
    return bound_scene(binding_id).occurrence(occurrence_key)


def resolve_entities(binding_id: str, operands: Iterable[Mapping[str, Any]]) -> list[BoundEntity]:
    """Each operand ``{occurrence_key, definition_binding_key, kind, topology_token}`` of binding *binding_id*, resolved
    in order on its instance's own body (a measurement: ``[e.measurement_entity() for e in ...]``).

    Raises :class:`~simplecadapi.scene.preview.BindingError` for the first operand that is refused.
    """
    binding = bound_scene(binding_id)
    resolved: list[BoundEntity] = []
    for operand in operands:
        if not isinstance(operand, Mapping):
            raise BindingError("invalid_request", "an entity is an object")
        resolved.append(
            binding.entity(
                operand.get("occurrence_key"),  # type: ignore[arg-type]
                operand.get("definition_binding_key"),  # type: ignore[arg-type]
                operand.get("kind"),  # type: ignore[arg-type]
                operand.get("topology_token"),  # type: ignore[arg-type]
            )
        )
    return resolved


def describe_resolution(binding_id: str, request: Mapping[str, Any]) -> dict[str, Any]:
    """JSON of what binding *binding_id* resolves *request* to: ``{"entities": [...]}`` for measurement operands,
    ``{"occurrence": {...}}`` for a section target (``occurrence_key``), or ``{"error_code", "message"}``.

    What the editor server's resolve route returns, and what an acceptance check compares (the native shapes stay
    here).
    """
    try:
        binding = bound_scene(binding_id)
        if "entities" in request:
            entities = request["entities"]
            if not isinstance(entities, list) or not entities:
                raise BindingError("invalid_request", "entities is a non-empty list")
            return {"ok": True, "entities": [entity.describe() for entity in resolve_entities(binding_id, entities)]}
        occurrence = binding.occurrence(request.get("occurrence_key"))  # type: ignore[arg-type]
        return {
            "ok": True,
            "occurrence": {
                "occurrence_key": occurrence.occurrence_key,
                "definition_binding_key": occurrence.definition_binding_key,
                "node_id": occurrence.node_id,
                "kind": occurrence.kind,
                "definition_id": occurrence.definition_id,
                "shape_type": str(occurrence.shape.ShapeType()).rsplit("TopAbs_", 1)[-1].lower(),
                "placement_mm": occurrence.transform,
                "matrix_mm": occurrence.matrix,
            },
        }
    except BindingError as error:
        return {"ok": False, **error.to_dict()}


def forget_bindings() -> None:
    """Drop every binding this kernel holds (a test's clean slate)."""
    with _bindings_lock:
        _bindings.clear()


def workplane_frames(values: dict[str, Any]) -> list[dict[str, Any]]:
    """The workplanes among *values*: ``{name, origin, x_axis, y_axis, normal}`` per variable, in world coordinates.

    The frames are the SDK's own (``SimpleWorkplane.origin`` ...), as the kernel computed them: an editor draws and
    sketches on them without recomputing any geometry.
    """

    from .._cpp import SimpleWorkplane

    out: list[dict[str, Any]] = []
    for name, value in values.items():
        if isinstance(value, SimpleWorkplane):
            out.append(
                {
                    "name": name,
                    "origin": [float(v) for v in value.origin],
                    "x_axis": [float(v) for v in value.x_dir],
                    "y_axis": [float(v) for v in value.y_dir],
                    "normal": [float(v) for v in value.normal],
                }
            )
    return out


def live_workplanes() -> list[dict[str, Any]]:
    """The workplane variables of the running notebook (see :func:`workplane_frames`); empty outside a kernel."""

    context = safe_get_context()
    if context is None:
        return []
    glbls = context.globals
    values = {name: glbls[name] for cell in context.graph.cells.values() for name in cell.defs if name in glbls}
    return workplane_frames(values)


def scene_tag_splits(scene: PreviewScene) -> list[dict[str, Any]]:
    """The tag splits behind the solids of *scene*, with the entities of each piece (``scad.list_tag_splits``).

    One row per split: ``tag``, ``into`` (the pieces' tags), ``op``, and ``pieces``: per entity that carries a piece's
    tag, ``piece`` (its index in ``into``), ``node_id`` (the scene node drawing it) and ``entity_id``.  The editor
    highlights the pieces and says what was split, so whoever looks can judge whether the split was meant.
    """

    from .._cpp import list_tag_splits, ql

    rows: dict[tuple, dict[str, Any]] = {}
    for key, solid in scene.solids.items():
        try:
            splits = list_tag_splits(solid)
        except Exception:  # noqa: BLE001 - a diagnostic never breaks the preview
            continue
        if not splits:
            continue
        definition, body = scene.definitions[key], scene.bodies.get(key)
        prefix = f"entity/{definition}/" if body is None else f"entity/{definition}/body:{body}/"
        nodes = [node.node_id for node in scene.nodes if node.part_key == key]
        entities = [("solid", solid)] + [("face", f) for f in ql.faces().resolve(solid)] + [
            ("edge", e) for e in ql.edges().resolve(solid)
        ]
        tagged = [(kind, entity, set(entity._list_tags())) for kind, entity in entities]
        for split in splits:
            row = rows.setdefault(
                (split["node_id"], split["tag"], split["source_topo_id"]),
                {"tag": split["tag"], "into": list(split["into"]), "op": split["op"], "pieces": []},
            )
            for index, name in enumerate(split["into"]):
                for kind, entity, tags in tagged:
                    if name in tags:
                        for node_id in nodes:
                            row["pieces"].append(
                                {"piece": index, "node_id": node_id, "entity_id": f"{prefix}{kind}/{entity.topo_id}"}
                            )
    return list(rows.values())


def live_tag_splits() -> list[dict[str, Any]]:
    """:func:`scene_tag_splits` of the scene last previewed in this kernel (empty before the first preview)."""

    return scene_tag_splits(_last_preview) if _last_preview is not None else []


def preview_entity_info(entity_id: str) -> dict[str, Any] | None:
    """The properties of one entity of the scene last previewed (see :func:`entity_info`)."""

    if _last_preview is None:
        return None
    return entity_info(_last_preview, entity_id)


def preview_refined(keys: list[str], linear_tolerance: float, angular_tolerance: float, path: str) -> int:
    """:func:`refine_preview` of the scene last previewed, written to *path* (the editor's server reads it and hands it to
    the page that asked); the number of parts written.  Before the first preview nothing is written and 0 returned."""

    if _last_preview is None:
        return 0
    data = refine_preview(_last_preview, keys, linear_tolerance=linear_tolerance, angular_tolerance=angular_tolerance)
    with open(path, "wb") as handle:
        handle.write(data)
    return len([key for key in keys if key in _last_preview.solids])


def publish_live(url: str, *, step: str = "", timeout: float = 60.0) -> LivePackage:
    """:func:`live_package`, then POST the package bytes to *url*."""

    package = live_package()
    request = urllib.request.Request(
        url,
        data=package.data,
        headers={"Content-Type": PACKAGE_MEDIA_TYPE, "X-Live-Step": step},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            response.read()
    except (urllib.error.URLError, OSError) as error:
        raise RuntimeError(f"publishing the package to {url} failed: {error}") from error
    return package


__all__ = [
    "bound_scene",
    "describe_resolution",
    "forget_bindings",
    "resolve_entities",
    "resolve_occurrence",
    "FailedCell",
    "LiveScope",
    "live_scope",
    "preview_product",
    "live_tag_splits",
    "live_workplanes",
    "scene_tag_splits",
    "workplane_frames",
    "LivePackage",
    "LiveUnavailableError",
    "live_package",
    "live_preview",
    "preview_entity_info",
    "preview_refined",
    "publish_live",
    "publish_preview",
]
