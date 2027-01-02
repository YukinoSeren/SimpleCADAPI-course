"""The editor server: webui static files + WS hub + the workspace's marimo kernel.

This is the ``sca edit <workspace>`` application.  The workspace is a plain
directory of SimpleCAD notebooks (:mod:`simplecadapi.runtime.workspace`).
The server hosts a marimo kernel for one notebook at a time
(:mod:`.kernel`); the kernel runs the notebook with the same executor
``sca run`` uses.  When the cells settle — whoever ran them — the server
asks the kernel for the product's package (``publish_live``), keeps the
bytes, and tells the webuis.  Commands from the webui are translated into
kernel cell operations; parameter values the webui sets are saved where the
kernel executor applies them (:mod:`simplecadapi.runtime.params`), so
marimo's own dataflow reruns exactly the cells that read them.
"""

from __future__ import annotations

import ast
import asyncio
import hashlib
import inspect
import json
import math
import os
import re
import socket
import sys
import tempfile
import threading
import time
import uuid
import webbrowser
from collections import OrderedDict
from pathlib import Path
from typing import Any, Callable, Mapping, NamedTuple

import uvicorn
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, Response
from starlette.routing import Route, WebSocketRoute
from starlette.staticfiles import StaticFiles
from starlette.websockets import WebSocketDisconnect

from ..runtime.cells import cell_keys
from ..runtime.config import NotebookConfig, read_notebook_config
from ..runtime._marimo import compile_cell
from ..runtime.params import (
    ParamSpec,
    commit_field_value,
    commit_value,
    list_module_parameters,
    list_parameters,
    parameters_in_cell,
    read_saved_params,
    write_saved_params,
)
from ..runtime.deps import file_digest, input_files
from ..runtime.workspace import features_in_cell, notebook_modules, scan_modules, scan_workspace
from .kernel import (
    ExecutionTicket,
    KernelExecutionCancelled,
    KernelExecutionRefused,
    KernelExecutionSuperseded,
    KernelQuery,
    KernelStopped,
    MarimoKernel,
)
from .measure import query_measurements
from .section_query import query_section
from .selection import MARKER, selection_cell_code, variable_names
from .templates import create_notebook
from ..scene.preview import MAGIC, PreviewError
from .explode_sidecar import part_bounds_gltf, plan_for_model, sidecar_name
from .preview_parts import PartStore, parse_preview
from .publish_state import Attempt, Composite, PlanState, PublishState, workspace_id_of
from .ws import WsHub, preview_frame


CLIENT_SESSION_HEADER = "X-Sca-Client-Session"
"""The request header naming the page (one opaque id per page load) a formal query comes from: with the section session
and binding it scopes which pending section query a newer one replaces (see :meth:`WorkspaceState.serve_query`)."""


def _preview_mapping_complete(nodes: Any) -> bool:
    """Whether every preview node has a unique non-empty occurrence/definition mapping."""
    if not isinstance(nodes, list) or not nodes:
        return False
    seen: set[str] = set()
    for node in nodes:
        if not isinstance(node, Mapping):
            return False
        occurrence = node.get("occurrence_key")
        definition = node.get("definition_binding_key")
        if not isinstance(occurrence, str) or not occurrence or not isinstance(definition, str) or not definition:
            return False
        if occurrence in seen:
            return False
        seen.add(occurrence)
    return True


def _model_digests_match(expected: Any, actual: Any) -> bool:
    """Whether two E-02b model digests describe the same model (root, definitions, occurrences and placements)."""
    if not isinstance(expected, Mapping) or not isinstance(actual, Mapping):
        return False
    if expected.get("root") != actual.get("root"):
        return False
    if expected.get("definitions") != actual.get("definitions"):
        return False
    left = expected.get("occurrences")
    right = actual.get("occurrences")
    if not isinstance(left, list) or not isinstance(right, list) or len(left) != len(right):
        return False

    def identity(entry: Any) -> tuple[tuple[str, ...], str] | None:
        if not isinstance(entry, Mapping):
            return None
        path = entry.get("path")
        definition = entry.get("definition")
        if not isinstance(path, list) or not all(isinstance(segment, str) for segment in path) or not isinstance(definition, str):
            return None
        return tuple(path), definition

    expected_by_key: dict[tuple[tuple[str, ...], str], Mapping[str, Any]] = {}
    for entry in left:
        key = identity(entry)
        if key is None or not isinstance(entry, Mapping) or key in expected_by_key:
            return False
        expected_by_key[key] = entry
    actual_by_key: dict[tuple[tuple[str, ...], str], Mapping[str, Any]] = {}
    for entry in right:
        key = identity(entry)
        if key is None or not isinstance(entry, Mapping) or key in actual_by_key:
            return False
        actual_by_key[key] = entry
    if set(expected_by_key) != set(actual_by_key):
        return False
    for key, entry in actual_by_key.items():
        placement = entry.get("placement")
        wanted = expected_by_key[key].get("placement")
        if not isinstance(placement, Mapping) or not isinstance(wanted, Mapping):
            return False
        for axis in ("origin", "x_axis", "y_axis", "z_axis"):
            a, b = wanted.get(axis), placement.get(axis)
            if not isinstance(a, list) or not isinstance(b, list) or len(a) != 3 or len(b) != 3:
                return False
            for x, y in zip(a, b):
                if not isinstance(x, (int, float)) or isinstance(x, bool) or not isinstance(y, (int, float)) or isinstance(y, bool):
                    return False
                if abs(float(x) - float(y)) > 1e-6:
                    return False
    return True


class _NotebookDependencies(NamedTuple):
    files: set[Path]
    modules: dict[str, Path]
    inputs: set[Path]
    child_dependencies: dict[Path, frozenset[Path]]

    def modules_to_reload(self, changed: set[Path]) -> set[str] | None:
        """None means only rerun use cells. Even an empty set reruns the entry notebook's setup."""
        direct = not changed.isdisjoint(self.modules.values()) or not changed.isdisjoint(self.inputs)
        names = set(self.modules) if direct else set()
        # Reload the affected child's local import graph. Dropping only a changed leaf module
        # leaves cached importers holding the old value of e.g. "from lot import BATCH".
        for child, dependencies in self.child_dependencies.items():
            if not changed.isdisjoint(dependencies):
                names.update(notebook_modules(child))
        return names if direct or names else None


class QueryOutcome(NamedTuple):
    """How a query a route put to the kernel ended (:meth:`WorkspaceState.serve_query`).

    ``answer`` is what the query's reader made of the kernel's answer when ``error_code`` is ``None``.  Otherwise
    ``error_code`` is an ``inspection-http-1`` code (``invalid_request``, ``not_ready``, ``stale_model``,
    ``superseded``, ``transport_error``) with the HTTP ``status`` to send it with.  ``gone``: the page disconnected first,
    nothing is to be sent.
    """

    answer: Any = None
    error_code: str | None = None
    message: str = ""
    status: int = 200
    gone: bool = False
    ticket: ExecutionTicket | None = None

    def error(self, **echo: Any) -> dict:
        """The error reply of the contract (``ok: false``, the code and message, then the echoed correlation values)."""
        return {"ok": False, "error_code": self.error_code or "internal_error", "message": self.message or str(self.error_code), **echo}


def _refused(code: str, message: str) -> QueryOutcome:
    return QueryOutcome(error_code=code, message=message, status=400 if code == "invalid_request" else 409)


async def _disconnected(request: Request) -> None:
    """Return once the client of *request* disconnects (its body already read)."""
    while True:
        message = await request.receive()
        if message.get("type") == "http.disconnect":
            return


def _webui_dir() -> Path:
    """The built webui: ``editor-web`` builds into the package directory
    (``npm run build``), and the wheel ships it from there."""
    return Path(__file__).resolve().parent / "webui"


DIST_DIR = _webui_dir()


def pick_notebook(workspace: Path, prefer: Path | None = None) -> Path | None:
    """The notebook to open first: the one asked for, else the product.

    Without a request that is the first assembly nothing else uses (the
    top of the product), else the first notebook.
    """
    if prefer is not None and prefer.is_file():
        return prefer.resolve()
    entries = scan_workspace(workspace)
    if not entries:
        return None
    used = {use for entry in entries for use in entry.uses}
    tops = [e for e in entries if e.kind == "assembly" and e.path not in used]
    chosen = (tops or entries)[0]
    return (workspace / chosen.path).resolve()


class _Model(NamedTuple):
    """The model the pages show, as one value: what it is made of, the part keys, the bytes of all of it, and the rest
    of its header (``root``, ``definitions``, ...: written back into every frame made of it)."""

    nodes: list[dict] | None
    keys: frozenset[str]
    data: bytes | None
    extra: Mapping[str, Any] = {}


class _Signing:
    """The signature being taken for one publish, and when it is done."""

    def __init__(self) -> None:
        self.value: str | None = None
        self.done = threading.Event()


class WorkspaceState:
    """Shared server state: hub + kernel + workspace info + latest envelopes.

    A webui that connects (or refreshes) later must still see the current
    model, so the latest envelope per type is cached and replayed.

    Parameter bursts collapse: while one rebuild is in flight, newer values
    accumulate in ``_pending_params`` and exactly one follow-up rebuild runs
    with the merged latest values ("latest wins").
    """

    # Envelope types worth replaying, in replay order.  "preview" is a light
    # revision event; the bytes themselves live on /api/package/latest.
    _REPLAYED = (
        "module",
        "notebook.cells",
        "notebook.features",
        "params.schema",
        "params.values",
        "preview",
        "selection",
        "workplanes",
        "tag_splits",
        "curves",
    )

    def __init__(self, workspace: Path, notebook: Path | None = None) -> None:
        self.workspace = workspace.expanduser().resolve()
        self.hub = WsHub()
        self.kernel: MarimoKernel | None = None
        self.notebook: Path | None = pick_notebook(self.workspace, notebook)
        self.port = 0
        # Who this editor is: a url can be reused by another process, an id is not.  It is in the
        # health answer and the record, and ``sca cell`` pins to it.
        self.instance = uuid.uuid4().hex[:12]
        # Which session the model belongs to and whether it can be queried (sent with every frame of the model).
        self.publish = PublishState(self.instance, workspace_id_of(str(self.workspace)))
        self._plan_stamp: tuple[int, int, int] | None = None  # the plan file as last read (see _watch_plan)
        self.lock = threading.Lock()
        self.latest: dict[str, dict] = {}
        self._workplanes: list[dict] | None = None  # the frames last sent (see _push_workplanes)
        self._tag_splits: list[dict] | None = None  # the tag splits last sent (see _push_tag_splits)
        self._curves: list[dict] | None = None  # the curves last sent (see _push_curves)
        self.value_kinds: dict[str, str] = {}  # what each top-level value is, as the kernel last said (solid, wire, face ...)
        # A cell failed and the model shown is the one before it: {failed, skipped, shown} (see runtime.live.preview_product)
        self.partial: dict | None = None
        self.latest_package_bytes: bytes | None = None  # a full package, made on demand (export)
        # The latest preview (replaced as a whole, so a reader on another thread never sees half of one) and the
        # parts of it by key: a page is sent only the parts it lacks.
        self._model = _Model(None, frozenset(), None)
        self.part_store = PartStore()
        self.preview_revision = 0
        self._package_event = threading.Event()
        self.selection: dict = {}
        self.selection_items: list[dict] = []
        self.viewport_png: bytes | None = None
        self.cells: list[dict] = []
        from .gui_features import FeatureService

        self.features = FeatureService(self)  # GUI-made features: commands and undo (see gui_features.py)
        self.specs: dict[str, ParamSpec] = {}
        self._pending_params: dict[str, float | int | bool] = {}
        self._rebuild_inflight = False
        self._rebuild_cond = threading.Condition()
        # One rebuild per interval; later slider batches keep merging.
        self._rebuild_min_interval = 0.35
        self._last_rebuild_at = 0.0
        self._watched: dict[Path, int] = {}
        self.module_path: Path | None = None
        self._pending_modules: dict[tuple[str, str], float | int | bool] = {}
        self._module_dirty: set[Path] = set()
        self._module_busy = False
        self._module_lock = threading.Lock()
        self._packages: OrderedDict[str, tuple[str, bytes]] = OrderedDict()
        self._publish_signature: str | None = None
        self._signing: _Signing | None = None
        self._signing_lock = threading.Lock()
        # The signature taken for each published binding (IA-05's stable-revision transport): a binding's model and
        # signature belong to the same settle, so a revision requested for that binding is checked against the inputs
        # of the build it names.  Keep only the recent ones (older bindings are no longer current).
        self._binding_signings: OrderedDict[str, _Signing] = OrderedDict()
        # Frozen input evidence of each binding (manifest file digests, effective saved params and live model digest)
        # for IA-05's stable-revision gate; the same lock guards both recent-binding tables.
        self._binding_inputs: OrderedDict[str, dict[str, Any]] = OrderedDict()
        # Source/input identity captured at the start of the actual kernel cell run (before any disk edits made
        # while a cell is still running).  Used with the binding to prove the revision belongs to the same run.
        self._run_inputs: dict[str, Any] | None = None
        self._run_inputs_lock = threading.Lock()
        self._stopped = False
        self._selection_code: str | None = None
        self._selection_busy = False
        self._selection_lock = threading.Lock()
        self._settle_timer: threading.Timer | None = None
        self._settle_lock = threading.Lock()
        self._settle_dirty = True  # a run ended (or the notebook just opened) since the last settle
        self._last_publish_error = ""
        self._generation = 0
        self._switch_lock = threading.Lock()
        self._booting: MarimoKernel | None = None
        self._setup_code: str | None = None
        self._edited_from: dict[str, set[str]] = {}
        self._shutdown = threading.Event()

    # -- notebook / kernel lifecycle ---------------------------------------------

    @property
    def config(self) -> NotebookConfig | None:
        return read_notebook_config(self.notebook) if self.notebook else None

    def open_notebook(self, rel_path: str, generation: int | None = None) -> None:
        """Switch the active notebook: restart the kernel on it.

        Runs synchronously (the caller wraps it in a thread): marimo boot
        takes seconds.  If nothing the notebook depends on changed since its
        model was last published, that model and the notebook's cells are shown
        at once, while the kernel boots.
        """
        target = self.resolve_notebook(rel_path)
        if generation is None:
            generation = self.reserve_switch()
            self.announce_opening(target)
        if not self._begin_switch(target, generation):
            return  # a later open was asked for meanwhile
        restored = self._restore(target, generation)
        self.start_kernel(target, restored=restored, generation=generation)

    def resolve_notebook(self, rel_path: str) -> Path:
        """The file of the workspace notebook *rel_path*; ``ValueError`` if it is none."""
        target = (self.workspace / rel_path).resolve()
        if not target.is_file() or self.workspace not in target.parents:
            raise ValueError(f"notebook outside workspace: {rel_path}")
        if read_notebook_config(target) is None:
            raise ValueError(f"not a SimpleCAD notebook (no [tool.simplecadapi]): {rel_path}")
        return target

    def announce_opening(self, target: Path) -> None:
        """Tell the webuis a notebook is being opened (they show it at once)."""
        self.hub.broadcast(
            {"type": "opening", "notebook": target.name, "path": target.relative_to(self.workspace).as_posix()}
        )

    def reserve_switch(self) -> int:
        """Take the next place in the order of opens.

        Taken where a request arrives, so that a later click wins however the
        threads that carry the opens out happen to be scheduled.
        """
        with self._switch_lock:
            self._generation += 1
            return self._generation

    def _begin_switch(self, target: Path, generation: int, *, activate: bool = True) -> bool:
        """Make *target* the notebook being opened, superseding any open in flight.

        The list of notebooks shows it as the current one from now on, not
        once its kernel is up; whatever an older open is still doing (booting a
        kernel, publishing) is cancelled: it notices it was superseded.

        Opening a notebook (even the one already open) is a new activation; restarting a lost kernel (*activate*
        false) keeps the activation and only drops the kernel's binding.
        """
        with self._switch_lock:
            if generation != self._generation:
                return False
            self.notebook = target
            # Let the webuis drop the old model now; commands have no kernel until the new one is up.
            with self.publish.lock:
                self.latest.clear()
                self._model = _Model(None, frozenset(), None)
                if activate:
                    composite = self.publish.activate(self._notebook_key(target))
                else:
                    composite = self.publish.kernel_lost("the kernel is restarting")
            self.emit_state(composite)
            with self._run_inputs_lock:
                self._run_inputs = None
            self._drop_kernel()
        return True

    def _notebook_key(self, notebook: Path | None) -> str | None:
        """The workspace-relative posix path of *notebook* (the session's ``notebook_key``)."""
        if notebook is None:
            return None
        try:
            return notebook.relative_to(self.workspace).as_posix()
        except ValueError:
            return notebook.name

    def _superseded(self, generation: int) -> bool:
        return generation != self._generation

    def _drop_kernel(self) -> None:
        with self.lock:
            old, self.kernel = self.kernel, None
            booting, self._booting = self._booting, None
        for kernel in (old, booting):
            if kernel is not None:
                kernel.stop()

    def start_kernel(
        self, notebook: Path, *, restored: bool = False, generation: int | None = None, restart: bool = False
    ) -> None:
        """Boot a marimo kernel for *notebook*, adopt it, and publish its product.

        Shared by server boot, open_notebook, and the auto-heal watch (*restart*: the same activation, a new kernel).
        With *restored* the notebook's last model and cells are already on screen.
        An open that is superseded while it boots (the person opened another
        notebook meanwhile) ends quietly: its kernel is stopped, nothing is shown.
        """
        if generation is None:
            generation = self.reserve_switch()
            if not self._begin_switch(notebook, generation, activate=not restart):
                return
            restored = self._restore(notebook, generation)
        self._workplanes = None  # a new notebook: its workplanes are sent on its first settle, whatever they are
        self._tag_splits = None
        self._curves = None
        self.value_kinds = {}
        self.partial = None
        kernel = MarimoKernel(
            notebook,
            server_port=self.port,
            on_run_complete=lambda: self._superseded(generation) or self.schedule_settle(),
            on_cell_status=lambda cell_id, status: self._superseded(generation) or self.cell_status(cell_id, status),
        )
        with self.lock:
            if self._superseded(generation):
                return
            self._booting = kernel
        # The notebook file and saved params as they are when the kernel begins running its cells.
        with self._run_inputs_lock:
            self._run_inputs = None
        self.capture_run_inputs()
        try:
            kernel.start()
            with self.lock:
                if self._superseded(generation):
                    kernel.stop()
                    return
                self._booting = None
                self.kernel = kernel
            # Envelopes from the previous model must not replay.
            self.selection = {}
            self.selection_items = []
            self.viewport_png = None
            self._last_publish_error = ""
            with self.publish.lock:
                if not restored:
                    self.latest.clear()
                    self._model = _Model(None, frozenset(), None)
                    self.cells = []
                    self.specs = {}
                # A new kernel epoch: no binding until this kernel's own model is taken.
                composite = self.publish.adopt_kernel(has_model=self._model.data is not None)
            self.emit_state(composite)
            self._plan_stamp = self._sidecar_stamp()
            self._watched = self._watched_files()[0]
            self._setup_code = _setup_code_of(notebook)
            self.hub.broadcast(self.hello())
            kernel.wait_instantiated()
            kernel.wait_idle()
            if self._superseded(generation):
                return
            self.settle()
        except Exception:
            kernel.stop()
            if self._superseded(generation):
                return  # its kernel was stopped under it; not an error
            raise
        threading.Thread(
            target=self._watch_files, args=(kernel,), name="file-watch", daemon=True
        ).start()
        threading.Thread(
            target=self._watch_notebook, args=(kernel,), name="notebook-watch", daemon=True
        ).start()

    # -- remembering what was published -----------------------------------------------

    def _signature(self, notebook: Path) -> str:
        """A digest of everything the notebook's model depends on.

        The notebook, the local modules it imports, the notebooks it runs and what
        they depend on, the data files they list, the values an editor saved, and the
        software versions: if it is the same as when a model was published, that
        model is the model.
        """
        import marimo

        from ..build.keys import generator_profile

        files = self._dependency_files(notebook).files
        files.add(notebook)
        config = read_notebook_config(notebook)
        payload = {
            "files": {path.as_posix(): file_digest(path) for path in sorted(files)},
            "saved": read_saved_params(config) if config is not None else {},
            "generator": dict(generator_profile()),
            "marimo": marimo.__version__,
        }
        return hashlib.sha256(json.dumps(payload, sort_keys=True, default=str).encode()).hexdigest()

    def _model_file(self, notebook: Path) -> Path:
        name = notebook.relative_to(self.workspace).as_posix().replace("/", "__")
        return self.snapshot_dir / "models" / f"{name}.scapreview"

    @staticmethod
    def _is_whole(data: bytes) -> bool:
        """Whether *data* is a model that stands on its own: every part its nodes draw is in it.

        A preview that is not one this server can split (a tool's own bytes) is kept as it is.  A delta (parts left
        out for a reader that has them) is not a model to keep: whoever restores it would not have those parts.
        """
        try:
            parsed = parse_preview(data)
        except PreviewError:
            return not data.startswith(MAGIC)  # (a damaged preview is no model; bytes that are not one are kept as they are)
        return parsed.needed <= parsed.parts.keys()

    def remember_model(self, notebook: Path, signature: str, data: bytes) -> None:
        """Keep *data* (a preview) as the model of *notebook* for *signature*, in memory and on disk."""
        if not self._is_whole(data):
            print("[sca edit] not keeping a model that is damaged or leaves out parts", file=sys.stderr)
            return
        key = notebook.relative_to(self.workspace).as_posix()
        self._packages[key] = (signature, data)
        self._packages.move_to_end(key)
        while len(self._packages) > 6:
            self._packages.popitem(last=False)
        try:
            target = self._model_file(notebook)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.with_suffix(".sig").write_text(signature, encoding="utf-8")
            temporary = target.with_suffix(".tmp")
            temporary.write_bytes(data)
            temporary.replace(target)
        except OSError as error:
            print(f"[sca edit] could not keep the model: {error}", file=sys.stderr)

    def _recall_model(self, notebook: Path, signature: str) -> bytes | None:
        key = notebook.relative_to(self.workspace).as_posix()
        known = self._packages.get(key)
        if known is not None and known[0] == signature:
            return known[1]
        target = self._model_file(notebook)
        try:
            if target.with_suffix(".sig").read_text(encoding="utf-8") == signature:
                return target.read_bytes()
        except OSError:
            pass
        return None

    def _restore(self, notebook: Path, generation: int | None = None) -> bool:
        """Show *notebook* from its last published model, if nothing it depends on changed.

        Its cells appear too, read from the file (not editable until the kernel is
        up); the kernel's own cells replace them, and its model replaces this one
        only if it differs.
        """
        try:
            data = self._recall_model(notebook, self._signature(notebook))
        except (OSError, ValueError):
            data = None
        if data is None or (generation is not None and self._superseded(generation)):
            return False
        if not self._is_whole(data):
            # (a file an older build kept, or a damaged one): nothing to show, and nothing to start the kernel on
            print(f"[sca edit] the kept model of {notebook.name} is not usable; building it again", file=sys.stderr)
            return False
        self.notebook = notebook
        self._publish_cells(_static_cells(notebook))
        with self.publish.lock:
            try:
                self.set_preview(data)
            except (KeyError, PreviewError) as error:
                print(f"[sca edit] the kept model of {notebook.name} is not usable ({error}); building it again", file=sys.stderr)
                return False
            composite = self.publish.cached()  # a picture until the kernel publishes: nothing can be queried on it
            self.preview_revision += 1
            self.emit(
                {
                    "type": "preview",
                    "revision": self.preview_revision,
                    "step": notebook.stem,
                    "name": notebook.stem,
                    "size": len(data),
                    "cached": True,
                    "partial": None,  # only a whole model is filed
                    "state": composite.to_wire(),
                }
            )
        self.hub.broadcast({"type": "status", "info": "restored from the last run; the kernel is starting…"})
        return True

    def watch_kernel(self) -> None:
        """Auto-heal: the marimo python session can die on crashes or
        external file edits while the marimo SERVER process stays alive
        (`kernel.alive` is blind to that).  Ask marimo whether it still has our
        session; two consecutive misses mean it is gone — restart.
        """
        failures = 0
        while True:
            time.sleep(5)
            kernel = self.kernel
            # Between kernels (a notebook is being opened) there is nothing to watch.
            if kernel is None or kernel._stop.is_set():
                failures = 0
                continue
            if not kernel.alive:
                self.hub.broadcast({"type": "status", "error": "marimo server exited — restarting kernel"})
            else:
                # Not a scratch snippet: one queued behind a long cell and given
                # up on interrupts the kernel (see MarimoKernel.execute).
                failures = 0 if kernel.session_exists() else failures + 1
                if failures < 2:
                    continue
                self.hub.broadcast({"type": "status", "error": "kernel session lost — restarting"})
            failures = 0
            try:
                assert self.notebook is not None
                self.start_kernel(self.notebook, restart=True)
                self.hub.broadcast({"type": "status", "recovered": self.notebook.name})
            except Exception as exc:
                self.hub.broadcast({"type": "status", "error": f"kernel restart failed: {exc}"})

    # -- child notebooks ---------------------------------------------------------

    def _watched_files(self) -> tuple[dict[Path, int], set[Path], set[Path]]:
        """The files whose edit changes the open notebook, with their mtimes.

        Returns ``(mtimes, own_modules, own_inputs)``.  *own_modules* are the
        local modules the notebook itself imports: the kernel has them loaded,
        so a change needs a reload and a rerun of every cell.  *own_inputs* are
        the project files its header lists (``inputs``, data the cells read):
        setup and local modules may read them during initialization.
        Child inputs are watched too, but stay associated with the child whose
        imports must be refreshed, even for a nested ``use`` call.
        """
        files: set[Path] = set()
        own: set[Path] = set()
        inputs: set[Path] = set()
        if self.notebook is not None:
            deps = self._dependency_files(self.notebook)
            files, own, inputs = deps.files, set(deps.modules.values()), deps.inputs
        if self.module_path is not None:
            files.add(self.module_path)
        mtimes: dict[Path, int] = {}
        for path in files:
            try:
                mtimes[path] = path.stat().st_mtime_ns
            except OSError:
                mtimes[path] = 0
        return mtimes, own, inputs

    def _dependency_files(self, notebook: Path) -> _NotebookDependencies:
        """Keep each child associated with both its declared inputs and transitive local imports."""
        entries = {entry.path: entry for entry in scan_workspace(self.workspace)}
        start = notebook.relative_to(self.workspace).as_posix()
        modules = notebook_modules(notebook)
        child_dependencies: dict[Path, frozenset[Path]] = {}
        config = read_notebook_config(notebook)
        inputs = set(input_files(config)) if config is not None else set()
        files = set(modules.values()) | inputs
        seen: set[str] = set()
        pending = list(entries[start].uses) if start in entries else []
        while pending:
            path = pending.pop()
            if path in seen:
                continue
            seen.add(path)
            if path in entries:
                pending.extend(entries[path].uses)
                imports = frozenset(self.workspace / module for module in entries[path].modules)
                files.update(imports)
                child = read_notebook_config(self.workspace / path)
                if child is not None:
                    declared = input_files(child)
                    files.update(declared)
                    child_dependencies[child.path] = imports | declared
        files |= {self.workspace / path for path in seen}
        return _NotebookDependencies(files, modules, inputs, child_dependencies)

    def _watch_files(self, kernel: MarimoKernel) -> None:
        while not kernel._stop.is_set():
            time.sleep(1.0)
            if self.kernel is not kernel:
                return
            try:
                current, _own, _inputs = self._watched_files()
                changed = {path for path, mtime in current.items() if self._watched.get(path) != mtime}
                changed |= {path for path in self._watched if path not in current}
                self._watched = current
                if changed:
                    self._files_changed(changed)
                self._watch_plan()
            except Exception as exc:
                self.hub.broadcast({"type": "status", "error": f"refresh failed: {str(exc)[-200:]}"})

    # -- the explode plan next to the notebook ------------------------------------------

    def _sidecar_stamp(self) -> tuple[int, int, int] | None:
        """The plan file's (mtime, size, inode) without following a link; ``None`` when there is none."""
        key = self._notebook_key(self.notebook)
        if key is None:
            return None
        try:
            info = os.lstat(self.workspace / sidecar_name(key))
        except OSError:
            return None
        return info.st_mtime_ns, info.st_size, info.st_ino

    def _watch_plan(self) -> None:
        """The plan file was created, edited, replaced or deleted: check it again against the current model.

        Only the plan changes: the model, its binding and its revision stay; the page gets one state frame.
        """
        stamp = self._sidecar_stamp()
        if stamp == self._plan_stamp:
            return
        self._plan_stamp = stamp
        with self.publish.lock:
            current = self.publish.current
            if not current.bound or self.scene_nodes is None:
                return  # no model to check it against: the next accepted publish checks it
            composite = self.publish.set_plan(current.binding_id, self._plan_state(self.scene_nodes))
            if composite is not None:
                self.emit_state(composite)

    def _bounds_of(self, key: str):
        stored = self.part_store.get(key)
        return None if stored is None else part_bounds_gltf(stored.meta, stored.data)

    def _plan_state(self, nodes: list[dict]) -> PlanState:
        """The plan of the open notebook checked against the model drawn by *nodes* (all of it, or the reason)."""
        key = self._notebook_key(self.notebook)
        if key is None:
            return PlanState("absent")
        outcome = plan_for_model(self.workspace, key, nodes, self._bounds_of)
        return PlanState(
            outcome.status,
            outcome.revision,
            outcome.plan.to_wire() if outcome.plan is not None else None,
            outcome.error_wire(),
        )

    def _files_changed(self, paths: set[Path], *, announce: bool = True) -> None:
        """Files the notebook depends on changed: reload / rerun what reads them."""
        if announce and self.module_path in paths:
            self.emit_module("external")
        with self._module_lock:
            self._module_dirty |= paths
            if self._module_busy:
                return
            self._module_busy = True
        threading.Thread(target=self._propagate, name="propagate", daemon=True).start()

    # -- the notebook file changed under the editor ------------------------------

    def _watch_notebook(self, kernel: MarimoKernel) -> None:
        """Take in edits made to the open notebook's file by someone else (an agent).

        The kernel holds the notebook in memory and writes the file on every edit
        the editor makes, so an outside edit that the kernel never hears of would be
        written over by the editor's next save.  Poll the file; once it has been
        quiet for one tick, compare it with the kernel's cells (a change the editor
        itself made shows no difference) and apply what differs.
        """
        stamp = self._stamp(self.notebook)
        pending: tuple[int, int] | None = None
        while not kernel._stop.is_set():
            time.sleep(0.3)
            if self.kernel is not kernel:
                return
            current = self._stamp(self.notebook)
            if current != stamp:
                stamp, pending = current, current
                continue
            if pending is None:
                continue
            pending = None
            try:
                self.ingest_external(kernel)
            except Exception as exc:
                self.hub.broadcast({"type": "status", "error": f"could not take in the file change: {str(exc)[-200:]}"})

    @staticmethod
    def _stamp(path: Path | None) -> tuple[int, int]:
        try:
            assert path is not None
            info = path.stat()
            return info.st_mtime_ns, info.st_size
        except (OSError, AssertionError):
            return 0, 0

    def ingest_external(self, kernel: MarimoKernel) -> None:
        """Make the kernel's cells equal the notebook file's, changing only what differs.

        Cells that differ are edited, created or deleted in place (the page updates
        without a reload), then the cells that changed are run and what they feed
        turns fresh.  A change the cell commands cannot carry (the setup cell, an
        ``@app.function`` cell) restarts the kernel instead.
        """
        import difflib

        from ..runtime._marimo import parse_notebook

        notebook = self.notebook
        if notebook is None:
            return
        with kernel.write_lock:
            try:
                parsed = parse_notebook(notebook.read_text(encoding="utf-8"))
            except (OSError, UnicodeError):
                return
            except SyntaxError as exc:
                self.hub.broadcast({"type": "status", "error": f"{notebook.name} has a syntax error ({exc.msg}, line {exc.lineno}); waiting for the next save"})
                return
            if parsed is None:
                return
            setup = next((c.code.strip() for c in parsed.cells if getattr(c, "name", None) == "setup"), "")
            if self._setup_code is not None and setup != self._setup_code:
                self.hub.broadcast({"type": "status", "working": "the setup cell changed on disk: restarting the kernel…"})
                self._in_thread(lambda: self.start_kernel(notebook))
                return
            disk = [
                (getattr(c, "name", None) or None, c.code)
                for c in parsed.cells
                if getattr(c, "name", None) != "setup"
            ]
            live = kernel.list_cells()
            norm = lambda code: code.strip()  # noqa: E731
            matcher = difflib.SequenceMatcher(
                None, [norm(c["code"]) for c in live], [norm(code) for _name, code in disk], autojunk=False
            )
            ops = [op for op in matcher.get_opcodes() if op[0] != "equal"]
            if not ops:
                return
            touched = [live[i]["code"] for _t, i1, i2, _j1, _j2 in ops for i in range(i1, i2)]
            touched += [code for _t, _i1, _i2, j1, j2 in ops for _name, code in disk[j1:j2]]
            if any(_is_function_cell(code) for code in touched):
                self.hub.broadcast({"type": "status", "working": "an @app.function cell changed on disk: restarting the kernel…"})
                self._in_thread(lambda: self.start_kernel(notebook))
                return
            ids = [c["id"] for c in live]
            changed: list[str] = []
            previous: str | None = None
            for tag, i1, i2, j1, j2 in matcher.get_opcodes():
                if tag == "equal":
                    previous = ids[i2 - 1] if i2 > i1 else previous
                    continue
                paired = min(i2 - i1, j2 - j1) if tag == "replace" else 0
                for offset in range(paired):
                    kernel.save_cell(ids[i1 + offset], disk[j1 + offset][1])
                    changed.append(ids[i1 + offset])
                    previous = ids[i1 + offset]
                for index in range(i1 + paired, i2):
                    kernel.delete_cell(ids[index])
                for name, code in disk[j1 + paired : j2]:
                    created = kernel.create_cell_after(previous, code, name, run=False)
                    new_id = _created_id(created)
                    if new_id is None:
                        raise RuntimeError("the kernel did not create a cell for the new code on disk")
                    changed.append(new_id)
                    previous = new_id
        self.hub.broadcast({"type": "status", "info": f"{notebook.name} changed on disk: {len(changed)} cell(s) updated, running them"})
        self.push_cells()
        self._in_thread(lambda: self._rerun_changed(kernel, changed))

    # -- the same cell edits, for an agent (``sca cell``) -------------------------

    def _brief(self, number: int, cell: dict) -> dict:
        brief = {
            "index": number,
            "id": cell["id"],
            "key": cell.get("key"),
            "name": cell.get("name"),
            "title": cell.get("title"),
            "status": cell.get("status"),
            "errors": cell.get("errors") or [],
            "output": cell.get("output"),
            "console": cell.get("console") or [],
            "readonly": bool(cell.get("readonly")),
            "ref": cell.get("ref"),
            "code": cell["code"],
        }
        if cell.get("blocked"):
            # The cell did not itself fail: an ancestor did (its report says which).
            brief["blocked"] = True
        return brief

    def cells_report(self, *, refresh: bool = True) -> dict:
        if refresh and self.kernel is not None:
            self.push_cells()
        upstream = _upstream_of(self.cells)
        place = {cell["id"]: (number, cell) for number, cell in enumerate(self.cells, start=1)}
        briefs = []
        for number, cell in enumerate(self.cells, start=1):
            brief = self._brief(number, cell)
            if brief["errors"] or brief.get("blocked"):
                # The cell the error names is often not the one at fault: say
                # what it reads, the failing ancestors first.
                brief["upstream"] = [
                    {
                        "index": place[dep][0],
                        "name": place[dep][1].get("name"),
                        "failing": bool(place[dep][1].get("errors")),
                    }
                    for dep in sorted(upstream.get(cell["id"], ()), key=lambda cid: place[cid][0])
                ]
            briefs.append(brief)
        return {
            "notebook": self.notebook.relative_to(self.workspace).as_posix() if self.notebook else None,
            # Agents poll this after a switch: the name flips at once, the
            # kernel is what makes a write go through instead of reading
            # "no kernel yet".
            "kernel": self.kernel is not None,
            "cells": briefs,
        }

    def _find_cell(self, ref: Any) -> dict:
        text = str(ref).strip()
        for cell in self.cells:
            if text in (cell["id"], cell.get("key")) or (text == cell.get("name") and text != "_"):
                return cell
        if text.isdigit() and 1 <= int(text) <= len(self.cells):
            return self.cells[int(text) - 1]
        raise KeyError(f"no cell {text!r} in {self.notebook.name if self.notebook else 'the notebook'}; run `sca cell ls`")

    def cell_command(self, op: str, body: dict) -> dict:
        """Run one cell operation for the CLI; returns the report or ``{"error": ...}``.

        The edit goes through the kernel exactly as one made in the page does, so the
        page shows it live and the file is written by the one writer that holds it.
        """
        kernel = self.kernel
        if kernel is None:
            return {"error": "the editor has no kernel yet; wait for it to start"}
        self._begin_run()
        self.push_cells()
        touched: list[str] = []
        source_changed = False
        try:
            if op == "edit":
                cell = self._find_cell(body.get("cell"))
                code = _module_code(str(body.get("code", "")))
                if _is_function_cell(cell["code"]):
                    return {"error": "this cell is an @app.function; edit it in the file (the editor takes the change in)"}
                if body.get("base") is not None and _module_code(str(body["base"])).strip() != _module_code(cell["code"]).strip():
                    return {"error": "conflict: the cell changed since you read it", "theirs": cell["code"]}
                if code.strip() != _module_code(cell["code"]).strip():
                    run = bool(body.get("run", True))
                    (kernel.edit_cell if run else kernel.save_cell)(cell["id"], code)
                    source_changed = True
                    if run:
                        # The edit runs the cell itself; the sweep adds the
                        # dependents it made stale — their state is the
                        # feedback the caller asked for.
                        kernel.wait_idle()
                        kernel.run_until_settled([])
                elif body.get("run", True):
                    kernel.run_until_settled([cell["id"]])
                touched = [cell["id"]]
            elif op == "insert":
                after = body.get("after")
                if after in (None, "end"):
                    anchor = self.cells[-1]["id"] if self.cells else None
                elif after == "start":
                    anchor = None
                else:
                    anchor = self._find_cell(after)["id"]
                code = _module_code(str(body.get("code", ""))) or "# new cell"
                name = str(body["name"]) if body.get("name") else None
                created = _created_id(kernel.create_cell_after(anchor, code, name, run=False))
                if created is None:
                    return {"error": "the kernel did not create the cell"}
                source_changed = True
                if body.get("run", True):
                    kernel.run_until_settled([created])
                touched = [created]
            elif op == "delete":
                cell = self._find_cell(body.get("cell"))
                kernel.delete_cell(cell["id"])
                source_changed = True
            elif op == "run":
                refs = body.get("cells") or []
                ids = [self._find_cell(ref)["id"] for ref in refs] or [c["id"] for c in self.cells]
                kernel.run_until_settled(ids)
                touched = ids
            else:
                return {"error": f"unknown cell operation {op!r}"}
        except KeyError as exc:
            return {"error": str(exc.args[0])}
        kernel.wait_idle()
        if source_changed:
            # A cell edit genuinely changed the notebook source (kernel and file); refresh its digest while keeping the
            # dependencies and saved params frozen, so the next publish binds the source it was actually built from.
            self.capture_source_inputs()
        self.push_cells()
        self.schedule_settle()
        report = self.cells_report(refresh=False)
        report["touched"] = [c["index"] for c in report["cells"] if c["id"] in touched]
        return report

    def _rerun_changed(self, kernel: MarimoKernel, changed: list[str]) -> None:
        self._begin_run()
        self.capture_run_inputs()
        kernel.run_until_settled(changed)
        self.schedule_settle()

    def _watch_workspace(self) -> None:
        """Tell the pages when notebooks appear or disappear under the workspace."""
        known = self._workspace_stamps()
        while not self._shutdown.is_set():
            time.sleep(0.7)
            try:
                current = self._workspace_stamps()
            except OSError:
                continue
            # The open notebook is rewritten by the editor on every edit; only its
            # appearing or vanishing counts.
            open_path = self.notebook
            changed = set(current) ^ set(known)
            changed |= {p for p in current if p in known and current[p] != known[p] and p != open_path}
            known = current
            if changed:
                self.hub.broadcast({"type": "workspace.changed"})

    def _workspace_stamps(self) -> dict[Path, int]:
        import os

        stamps: dict[Path, int] = {}
        for directory, subdirectories, files in os.walk(self.workspace):
            subdirectories[:] = [
                name for name in subdirectories
                if not name.startswith((".", "_")) and name not in _SKIPPED_DIRS
            ]
            for name in files:
                if name.endswith(".py") and not name.startswith("_"):
                    path = Path(directory) / name
                    try:
                        stamps[path] = path.stat().st_mtime_ns
                    except OSError:
                        continue
        return stamps

    def _propagate(self) -> None:
        """Serialized, coalescing: one reload covers every change that arrived meanwhile."""
        kernel = None
        try:
            while True:
                with self._module_lock:
                    paths, self._module_dirty = self._module_dirty, set()
                    if not paths:
                        self._module_busy = False
                        return
                kernel = self.kernel
                if kernel is None or self.notebook is None:
                    continue
                reload_names = self._dependency_files(self.notebook).modules_to_reload(paths)
                if reload_names is not None:
                    shown = ", ".join(path.name for path in sorted(paths))
                    self.hub.broadcast({"type": "status", "working": f"reloading {shown}…"})
                    # Sample before the run, but never expose a new digest to an early settle, a failed
                    # reload or a different kernel. The old digest fails the disk check while the reload runs.
                    captured = self._read_manifest()
                    result = kernel.reload_modules(sorted(reload_names))
                    if result.get("success") is not True:
                        raise RuntimeError("could not reload notebook modules")
                    if not kernel.wait_idle(300):
                        raise TimeoutError("notebook reload did not finish")
                    if kernel is not self.kernel:
                        continue
                    self._apply_dependency_inputs(kernel, captured)
                else:
                    uses = [cell["id"] for cell in self.cells if "use(" in cell["code"]]
                    if not uses:
                        continue
                    self.capture_dependency_inputs()
                    kernel.run_until_settled(uses)
                self._begin_run()
                self.schedule_settle()
        except Exception as exc:
            with self._module_lock:
                # Retry this batch on the next edit, without spinning on a persistent reload failure.
                if kernel is not None and kernel is self.kernel:
                    self._module_dirty.update(paths)
                self._module_busy = False
            self.hub.broadcast({"type": "status", "error": f"reload failed: {str(exc)[-300:]}"})

    # -- the module view -----------------------------------------------------------

    def modules(self) -> list[dict]:
        return [module.to_dict() for module in scan_modules(self.workspace)]

    def emit_module(self, origin: str) -> None:
        """Tell the webuis about the module open in the module view."""
        path = self.module_path
        if path is None or not path.is_file():
            self.emit({"type": "module", "path": None})
            return
        try:
            code = path.read_text(encoding="utf-8")
        except OSError:
            return
        relative = path.relative_to(self.workspace).as_posix()
        used_by = next((m["used_by"] for m in self.modules() if m["path"] == relative), [])
        params = []
        for spec in list_module_parameters(path):
            row = spec.to_dict()
            row["id"] = spec.name
            row["value"] = spec.default
            row["modified"] = False
            params.append(row)
        self.emit(
            {
                "type": "module",
                "origin": origin,
                "path": relative,
                "name": path.name,
                "code": code,
                "used_by": used_by,
                "params": params,
            }
        )

    def open_module(self, rel_path: str) -> None:
        target = (self.workspace / rel_path).resolve()
        if self.workspace not in target.parents or not target.is_file() or target.suffix != ".py":
            raise ValueError(f"not a module of this workspace: {rel_path}")
        self.module_path = target
        self._watched = self._watched_files()[0]
        self.emit_module("open")

    def save_module(self, rel_path: str, code: str) -> None:
        """Autosave from the module view; the dependents follow."""
        target = self._module_file(rel_path)
        if target.read_text(encoding="utf-8") == code:
            return
        target.write_text(code, encoding="utf-8")
        self._after_module_write(target, "save")

    def set_module_params(self, rel_path: str, values: dict[str, float | int | bool]) -> None:
        """Write parameter values into the dataclass defaults of the module."""
        target = self._module_file(rel_path)
        code = target.read_text(encoding="utf-8")
        for name, value in values.items():
            class_name, dot, field = name.partition(".")
            changed = (
                commit_field_value(code, class_name, field, value) if dot else commit_value(code, name, value)
            )
            if changed is None:
                self.hub.broadcast({"type": "status", "error": f"cannot write {name} into {target.name}"})
                continue
            code = changed
        if code != target.read_text(encoding="utf-8"):
            target.write_text(code, encoding="utf-8")
            self._after_module_write(target, "param")

    def _module_file(self, rel_path: str) -> Path:
        target = (self.workspace / rel_path).resolve()
        if self.workspace not in target.parents or not target.is_file() or target.suffix != ".py":
            raise ValueError(f"not a module of this workspace: {rel_path}")
        return target

    def _after_module_write(self, target: Path, origin: str) -> None:
        # Our own write: the watcher must not fire a second reload for it.
        try:
            self._watched[target] = target.stat().st_mtime_ns
        except OSError:
            pass
        self.emit_module(origin)
        self._files_changed({target}, announce=False)

    def cell_status(self, cell_id: str, status: str) -> None:
        """A cell's state changed in the kernel: tell the webuis (its run button shows it)."""
        title = None
        for cell in self.cells:
            if cell["id"] == cell_id:
                cell["status"] = status
                title = cell.get("title")
        self.hub.broadcast({"type": "cell.status", "id": cell_id, "status": status, "title": title})

    def remember(self, envelope: dict) -> None:
        if envelope.get("type") in self._REPLAYED:
            self.latest[envelope["type"]] = envelope

    def emit(self, envelope: dict) -> None:
        self.remember(envelope)
        if envelope.get("type") == "preview":
            envelope = {**envelope, "transport": "delta"}  # (a replay or a resync of it says so instead)
        if envelope.get("type") == "preview" and not envelope.get("unchanged") and self.latest_preview_bytes:
            if self.scene_nodes is not None:
                nodes, store, extra = self.scene_nodes, self.part_store, self._model.extra
                # Each page gets the parts it lacks, together with the event that announces the model.
                self.hub.broadcast_preview(
                    lambda known: preview_frame(envelope, store.assemble(nodes, omit=known, extra=extra)), self.latest_keys
                )
            else:
                self.hub.broadcast_bytes(preview_frame(envelope, self.latest_preview_bytes))
        else:
            self.hub.broadcast(envelope)

    def confirm_binding(self, binding_id: str) -> bool:
        """The binding *binding_id* was confirmed queryable (E-02c: the kernel's native instance resolver answered for
        it): exact queries may run on it once a page shows its model.  False, and nothing changes, when it is not the
        current pending binding (see :meth:`PublishState.confirm_binding`)."""
        with self.publish.lock:
            composite = self.publish.confirm_binding(binding_id)
            if composite is not None:
                self.emit_state(composite)
        return composite is not None

    def revoke_binding(self, binding_id: str, reason: str) -> bool:
        """The binding *binding_id* cannot be queried: its model stays on screen, display only."""
        with self.publish.lock:
            composite = self.publish.revoke_binding(binding_id, reason)
            if composite is not None:
                self.emit_state(composite)
        return composite is not None

    def emit_state(self, composite: Composite) -> None:
        """Tell the pages the publish state changed while the model bytes did not (a failure, a new kernel, a plan)."""
        self.hub.broadcast({"type": "preview.state", "transport": "state", "state": composite.to_wire()})

    @property
    def latest_preview_bytes(self) -> bytes | None:
        return self._model.data

    @latest_preview_bytes.setter
    def latest_preview_bytes(self, data: bytes | None) -> None:
        self._model = _Model(None, frozenset(), data)  # bytes that are not split into parts

    @property
    def scene_nodes(self) -> list[dict] | None:
        return self._model.nodes

    @property
    def latest_keys(self) -> frozenset[str]:
        return self._model.keys

    def take_signing(self) -> "_Signing | None":
        """The signing of the publish that is arriving, handed out once: a second post under it has none to file under."""
        with self._signing_lock:
            signing, self._signing = self._signing, None
        return signing

    def register_publish_signing(self, binding_id: str, signing: "_Signing | None") -> None:
        """Remember *signing* as the signature of *binding_id*'s accepted model (IA-05 stable revision)."""
        if signing is None or not binding_id:
            return
        with self._signing_lock:
            self._binding_signings[binding_id] = signing
            self._binding_signings.move_to_end(binding_id)
            while len(self._binding_signings) > 16:
                self._binding_signings.popitem(last=False)

    def take_published_signing(self, binding_id: str) -> "_Signing | None":
        with self._signing_lock:
            return self._binding_signings.get(binding_id)

    @staticmethod
    def _manifest_files(notebook: Path, workspace: Path) -> tuple[tuple[tuple[str, str, str | None], ...], tuple[dict[str, Any], ...]] | None:
        from ..runtime.provenance import declared_manifest

        try:
            manifest = declared_manifest(notebook, root=workspace)
        except Exception:  # noqa: BLE001 - without a manifest this binding cannot prove its inputs
            return None
        files = tuple((entry.path, entry.role, entry.sha256) for entry in manifest.files)
        problems = tuple(problem.to_wire() for problem in manifest.problems)
        return files, problems

    def _read_manifest(self) -> tuple[tuple[tuple[str, str, str | None], ...], tuple[dict[str, Any], ...]] | None:
        notebook = self.notebook
        if notebook is None:
            return None
        return self._manifest_files(notebook, self.workspace)

    def _read_saved_params(self) -> dict[str, float | int | bool] | None:
        notebook = self.notebook
        if notebook is None:
            return None
        try:
            config = read_notebook_config(notebook)
            return read_saved_params(config) if config is not None else None
        except Exception:  # noqa: BLE001 - an unreadable saved-params file cannot prove the inputs
            return None

    def _main_notebook_path(self) -> str | None:
        return self._notebook_key(self.notebook)

    def capture_run_inputs(self) -> None:
        """Freeze the whole manifest and saved params when the kernel actually (re)loads the notebook source.

        Called at a genuine full reload only (a fresh kernel boot, or the notebook file synced into the kernel).  A
        parameter write, a module/declared-input reload, or re-running cells does not reload the notebook source, so
        none of those may re-capture the notebook's own digest.
        """
        captured = self._read_manifest()
        with self._run_inputs_lock:
            if captured is None:
                self._run_inputs = None
                return
            files, problems = captured
            self._run_inputs = {
                "files": files,
                "manifest_problems": problems,
                "saved_params": self._read_saved_params(),
            }

    def capture_source_inputs(self) -> None:
        """Refresh only the notebook's own source file after a cell edit; dependencies and params stay frozen."""
        captured = self._read_manifest()
        if captured is None:
            return
        files, problems = captured
        source = self._main_notebook_path()
        with self._run_inputs_lock:
            current = self._run_inputs
            if current is None:
                return
            keep = tuple(entry for entry in current["files"] if entry[0] != source)
            refresh = tuple(entry for entry in files if entry[0] == source)
            current["files"] = tuple(sorted(keep + refresh))
            current["manifest_problems"] = problems

    def capture_dependency_inputs(self) -> None:
        """Refresh only the dependency files (modules, declared inputs, use children); the notebook source stays frozen."""
        self._apply_dependency_inputs(self.kernel, self._read_manifest())

    def _apply_dependency_inputs(
        self,
        kernel: MarimoKernel | None,
        captured: tuple[tuple[tuple[str, str, str | None], ...], tuple[dict[str, Any], ...]] | None,
    ) -> None:
        if captured is None:
            return
        files, problems = captured
        source = self._main_notebook_path()
        with self._run_inputs_lock:
            current = self._run_inputs
            if current is None or kernel is not self.kernel:
                return
            keep = tuple(entry for entry in current["files"] if entry[0] == source)
            refresh = tuple(entry for entry in files if entry[0] != source)
            current["files"] = tuple(sorted(keep + refresh))
            current["manifest_problems"] = problems

    def capture_param_inputs(self) -> None:
        """Refresh only the saved params after a parameter write; the manifest stays frozen."""
        with self._run_inputs_lock:
            current = self._run_inputs
            if current is None:
                return
            current["saved_params"] = self._read_saved_params()

    @staticmethod
    def _effective_matches_saved(
        effective: Any,
        saved: Mapping[str, Any],
        defaults: Mapping[str, Any],
    ) -> bool:
        if not isinstance(effective, dict):
            return False
        if any(name not in effective for name in saved):
            return False
        for name, value in effective.items():
            if isinstance(value, bool):
                pass
            elif isinstance(value, (int, float)) and not (isinstance(value, float) and not math.isfinite(value)):
                pass
            else:
                return False
            expected = saved[name] if name in saved else defaults.get(name)
            if expected is None or value != expected:
                return False
        return True

    def capture_binding_inputs(self, binding_id: str, report: Mapping[str, Any] | None, notebook: Path | None) -> None:
        """Freeze the source-file manifest and the effective saved parameters that belong to *binding_id*."""
        if notebook is None:
            return
        effective = report.get("effective_params") if isinstance(report, Mapping) else None
        defaults: dict[str, float | int | bool] = {}
        try:
            defaults = {spec.name: spec.default for spec in list_parameters(notebook)}
        except Exception:  # noqa: BLE001
            defaults = {}
        for name, spec in self.specs.items():
            defaults.setdefault(name, spec.default)
        with self._run_inputs_lock:
            run_inputs = dict(self._run_inputs) if self._run_inputs is not None else None
        if run_inputs is not None:
            # The actual build is authoritative: disk edits made while a cell was running (or after the model cells
            # ran but before publish) must not replace its source manifest or saved parameters.
            files = run_inputs["files"]
            problems = run_inputs["manifest_problems"]
            run_saved = run_inputs.get("saved_params")
            if isinstance(run_saved, dict) and self._effective_matches_saved(effective, run_saved, defaults):
                saved: dict[str, float | int | bool] | None = dict(run_saved)
            else:
                saved = None
        else:
            # No run-start snapshot (the capture failed, or no build happened): never invent inputs from the current
            # disk.  The revision route then refuses until a genuine reload rebuilds and freezes them again.
            files = None
            problems = ()
            saved = None
        model_digest = report.get("model_digest") if isinstance(report, Mapping) else None
        with self._signing_lock:
            self._binding_inputs[binding_id] = {
                "files": files,
                "manifest_problems": problems,
                "saved_params": saved,
                "model_digest": model_digest if isinstance(model_digest, dict) else None,
                "mapping_complete": _preview_mapping_complete(self.scene_nodes),
            }
            self._binding_inputs.move_to_end(binding_id)
            while len(self._binding_inputs) > 16:
                self._binding_inputs.popitem(last=False)

    def binding_inputs(self, binding_id: str) -> dict[str, Any] | None:
        with self._signing_lock:
            return self._binding_inputs.get(binding_id)

    def _materialize_binding_inputs(self, evidence: Mapping[str, Any], target: Path) -> Path | None:
        """Copy the frozen manifest into *target* with the frozen saved parameters; None when a byte differs."""
        workspace = self.workspace.resolve()
        for path, _role, digest in evidence.get("files", ()):
            if not isinstance(path, str) or not isinstance(digest, str):
                return None
            relative = Path(path)
            if relative.is_absolute() or ".." in relative.parts:
                return None
            source = (workspace / relative).resolve()
            try:
                source.relative_to(workspace)
            except ValueError:
                return None
            try:
                data = source.read_bytes()
            except OSError:
                return None
            if hashlib.sha256(data).hexdigest() != digest:
                return None
            destination = target / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(data)
        notebook_rel = self._notebook_key(self.notebook)
        if notebook_rel is None:
            return None
        snapshot_notebook = target / Path(notebook_rel)
        if not snapshot_notebook.is_file():
            return None
        config = read_notebook_config(snapshot_notebook)
        if config is None:
            return None
        write_saved_params(config, dict(evidence.get("saved_params") or {}))
        return snapshot_notebook

    def set_preview(self, data: bytes) -> bool:
        """Take *data* (a full preview, or one with parts the store already holds) as the latest model.

        Returns whether it is the model already held.  Bytes that are not a preview are kept as they are.  Raises
        ``KeyError`` (with the missing part keys) when a part is neither in *data* nor in the store, and
        :class:`PreviewError` when *data* announces itself as a preview and is not a readable one.
        """
        try:
            parsed = parse_preview(data)
        except PreviewError:
            if data.startswith(MAGIC):
                raise  # a preview that is damaged, or of a schema this server does not know: not bytes to keep
            # Not a preview at all (a tool's own bytes): kept and sent whole.
            unchanged = self.latest_preview_bytes == data
            self.latest_preview_bytes = bytes(data)
            return unchanged
        missing = self.part_store.missing(parsed.needed - parsed.parts.keys())
        if missing:
            raise KeyError(sorted(missing))
        self.part_store.put(parsed.parts, keep=parsed.needed)
        self.part_store.touch(parsed.needed)
        full = self.part_store.assemble(parsed.nodes, extra=parsed.extra)
        unchanged = self.latest_preview_bytes == full
        self._model = _Model(parsed.nodes, frozenset(parsed.needed), full, parsed.extra)
        return unchanged

    def full_preview_frame(self, envelope: dict, transport: str = "replay") -> bytes | None:
        """The frame that gives a page the whole model with *envelope*, else ``None`` (no model yet).

        It carries the current publish state (read with the model, under the same lock): the state may have moved on
        since *envelope* was made (a failure, a new kernel, a plan), the model bytes have not.
        """
        with self.publish.lock:
            data = self.latest_preview_bytes
            state = self.publish.current.to_wire()
        if envelope.get("type") != "preview" or not data:
            return None
        return preview_frame({**envelope, "unchanged": False, "state": state, "transport": transport}, data)

    def state_envelope(self, transport: str = "replay") -> dict:
        """The current publish state as a ``preview.state`` envelope (a page that joins when there is no model)."""
        return {"type": "preview.state", "transport": transport, "state": self.publish.current.to_wire()}

    def accept_publish(self, attempt: Attempt | None, data: bytes, partial: dict | None, step: str) -> dict | None:
        """Take the model a kernel posted for *attempt* (``None``: a POST with no token) and tell the pages.

        The check that the attempt is still the latest one of the current activation and kernel, the model swap and
        the new publish state happen under one lock: a POST of an older kernel or activation that raced a switch
        changes nothing and ``None`` is returned.  Raises like :meth:`set_preview` for bytes that cannot be taken.
        """
        with self.publish.lock:
            if attempt is not None and not self.publish.is_current(attempt):
                return None
            unchanged = self.set_preview(data)
            whole = attempt is not None and partial is None
            plan = self._plan_state(self.scene_nodes) if whole and self.scene_nodes is not None else PlanState()
            if whole:
                self._plan_stamp = self._sidecar_stamp()
            composite = self.publish.accept(attempt, partial=partial is not None, plan=plan)
            self.partial = partial
            self.preview_revision += 1
            envelope = {
                "type": "preview",
                "revision": self.preview_revision,
                "step": step,
                "name": self.notebook.stem if self.notebook else None,
                "size": len(self.latest_preview_bytes or b""),
                # The model on screen is this model: nothing to reload (the state still moves on).
                "unchanged": unchanged,
                # A cell failed: this is the model before it ({failed, skipped, shown}); None for the whole product.
                "partial": partial,
                "state": composite.to_wire(),
            }
            self.emit(envelope)
            return envelope

    def replay(self) -> list[dict]:
        return [self.latest[key] for key in self._REPLAYED if key in self.latest]

    def hello(self) -> dict:
        return {
            "type": "hello",
            # pages that read the publish state (``state`` on preview frames, ``preview.state``) check the server by it
            "protocol": 2,
            "ai_offline": hasattr(self, "ai_studio"),
            "inspection_only": getattr(self,"inspection_only",False),
            "server_instance_id": self.instance,
            "workspace": str(self.workspace),
            "notebook": self.notebook.name if self.notebook else None,
            "path": self.notebook.relative_to(self.workspace).as_posix() if self.notebook else None,
            "kernel": self.kernel is not None and self.kernel.alive,
            "marimo_url": self.kernel.marimo_url if self.kernel else None,
        }

    def settled_error(self) -> dict | None:
        """The publish error of the last settle, for a page that connects late.

        ``status`` envelopes are momentary and not replayed, but a page that
        refreshes after a failed publish must still learn why no model is
        coming — its veil only lifts on a ``preview`` or an error.
        """
        if not self._last_publish_error:
            return None
        return {"type": "status", "error": self._last_publish_error[-300:]}

    # -- settling: the cells ran; publish what they made -----------------------

    def schedule_settle(self) -> None:
        """A batch of cell runs ended: settle once the activity calms down."""
        with self._settle_lock:
            if self._settle_timer is not None:
                self._settle_timer.cancel()
            self._settle_dirty = True
            self._settle_timer = threading.Timer(0.12, self._settle_in_thread)
            self._settle_timer.daemon = True
            self._settle_timer.start()

    def _sign_in_background(self) -> None:
        """Start taking the signature of what is about to be published (see :meth:`after_publish`)."""
        notebook = self.notebook
        self._publish_signature = None
        signing = _Signing()
        with self._signing_lock:
            self._signing = signing
        if notebook is None:
            signing.done.set()
            return

        def work() -> None:
            began = time.perf_counter()
            try:
                signing.value = self._signature(notebook)
            except (OSError, ValueError) as error:
                signing.value = None
                print(f"[sca edit] could not sign the notebook ({error}); the model will not be filed", file=sys.stderr)
            if self._signing is signing:
                self._publish_signature = signing.value
            signing.done.set()
            if os.environ.get("SCA_EDITOR_TRACE"):
                print(f"[sca edit] signature {(time.perf_counter() - began) * 1000:.0f} ms (beside the build)", file=sys.stderr, flush=True)

        threading.Thread(target=work, name="signature", daemon=True).start()

    def after_publish(self, arrived: float, posted: int, signing: "_Signing | None", model: bytes | None) -> None:
        """What follows a published preview: file *model* under the signature taken for it, write the snapshot.

        The signature and the model are the pair of one publish: a later publish does not change them under it.
        """
        try:
            signature = None
            if signing is not None:
                signing.done.wait()
                signature = signing.value
            if signing is None and os.environ.get("SCA_EDITOR_TRACE"):
                print("[sca edit] a preview that no settle asked for: not filed", file=sys.stderr, flush=True)
            if self.notebook is not None and signature is not None and model:
                self.remember_model(self.notebook, signature, model)
            self.write_snapshot()
        finally:
            if os.environ.get("SCA_EDITOR_TRACE"):
                print(
                    f"[sca edit] push: {(time.perf_counter() - arrived) * 1000:.0f} ms until filed ({posted / 1e6:.2f} MB posted, "
                    f"model {len(model or b'') / 1e6:.2f} MB)",
                    file=sys.stderr,
                    flush=True,
                )

    def _settle_in_thread(self) -> None:
        try:
            with self._settle_lock:
                if not self._settle_dirty:
                    # The settle that ran meanwhile (a boot's own, which the run it ended with also asked for)
                    # already published what these runs made.
                    return
            self.settle()
        except Exception as exc:  # never let a timer thread die silently
            self.hub.broadcast({"type": "status", "error": str(exc)[-300:]})

    def settle(self) -> None:
        """Push the cells, features and parameters, then the product package."""
        kernel = self.kernel
        if kernel is None:
            return
        with self._settle_lock:
            self._settle_dirty = False
            began = time.perf_counter()
            # The signature of what is published is taken as the build starts, beside it: it is only needed to
            # file the model once it is published, so it must not hold the model back.
            self._sign_in_background()
            # One round trip into the kernel: it lists the cells in the same call that publishes the preview
            # (the kernel keeps what it listed for the push below).
            signed = began
            attempt = self.publish.begin()
            url = self.preview_url if attempt is None else f"{self.preview_url}?publish={attempt.token}"
            config = self.config
            param_names: set[str] = set(self.specs)
            if config is not None:
                param_names |= set(read_saved_params(config))
            if self.notebook is not None:
                try:
                    param_names |= {spec.name for spec in list_parameters(self.notebook)}
                except Exception:  # noqa: BLE001 - the kernel reports unreadable notebooks itself
                    pass
            try:
                publish = kernel.publish_preview
                try:
                    accepts_names = "param_names" in inspect.signature(publish).parameters
                except (TypeError, ValueError):
                    accepts_names = False
                if accepts_names:
                    result = publish(url, step=self.notebook.stem if self.notebook else "", param_names=sorted(param_names))
                else:
                    result = publish(url, step=self.notebook.stem if self.notebook else "")
            except Exception as error:
                # The kernel call itself failed (it timed out, the kernel went away): whether the model was taken is
                # what the server recorded, and if it recorded nothing it cannot tell.
                self._finish_publish(attempt, "unknown", f"the kernel did not answer the publish ({type(error).__name__})")
                raise
            published = time.perf_counter()
            if isinstance(result.get("kinds"), dict):
                self.value_kinds = {str(k): str(v) for k, v in result["kinds"].items()}
            self.push_cells()
            self._push_workplanes(result.get("workplanes"))
            self._push_curves(result.get("curves"))
            if result.get("ok"):  # a failed preview keeps what was last shown
                self._push_tag_splits(result.get("tag_splits"))
            if os.environ.get("SCA_EDITOR_TRACE"):
                print(
                    f"[sca edit] settle: kernel call {(published - signed) * 1000:.0f} ms "
                    f"(compile {result.get('compile_ms', '-')}, encode {result.get('encode_ms', '-')}, post {result.get('post_ms', '-')}), "
                    f"cells {(time.perf_counter() - published) * 1000:.0f} ms",
                    file=sys.stderr,
                    flush=True,
                )
            if result.get("ok"):
                # (the server took the model when the kernel posted it; if it did not, it cannot tell why)
                self._finish_publish(attempt, "unknown", "the kernel reported a publish the server did not take")
                self._settle_binding(result.get("binding"))
                self._last_publish_error = ""
                self._stopped = False
                return
            message = str(result.get("error", ""))
            if kernel.setup_errors:
                # No product because the notebook's setup failed (a module it imports
                # does not compile): that is the cause, not the missing product.
                message = f"setup failed — {kernel.setup_errors[0]}"
            self._finish_publish(attempt, *self._publish_failure(message, stopped=self._stopped, setup=bool(kernel.setup_errors)))
            if self._stopped:
                # The person stopped the run: its cells have no product, and that is no fault.
                self._stopped = False
                self._last_publish_error = ""
                self.hub.broadcast({"type": "status", "info": "stopped"})
                return
            # A notebook mid-edit has no product yet; say so once, not per run.
            if message != self._last_publish_error:
                self._last_publish_error = message
                self.hub.broadcast({"type": "status", "error": message[-300:]})

    def _settle_binding(self, report: Any) -> None:
        """The kernel bound the model the server took (or could not): confirm that binding, or revoke it with the
        kernel's reasons (E-02c).  A report of a binding that is no longer current changes nothing; no report (a kernel
        that binds nothing) leaves the binding pending, so it is never queryable."""
        if not isinstance(report, dict) or not isinstance(report.get("binding_id"), str):
            return
        binding_id = report["binding_id"]
        if report.get("ok") is True:
            with self.publish.lock:
                current = self.publish.current
                belongs = current.binding_id == binding_id
            if belongs:
                self.capture_binding_inputs(binding_id, report, self.notebook)
            self.confirm_binding(binding_id)
            return
        problems = [str(problem) for problem in report.get("problems") or []] or ["the kernel could not bind the model"]
        self.revoke_binding(binding_id, "the model cannot be resolved: " + "; ".join(problems)[:300])

    def query_refusal(self, identity: Any) -> tuple[str, str] | None:
        """Why a formal query naming *identity* may not run now: ``(error_code, message)``, else ``None``.

        *identity* carries the session and binding a page copied from the state it applied: ``server_instance_id``,
        ``activation_epoch``, ``kernel_epoch`` and ``binding_id`` (``inspection-http-1``'s query identity).  A query of
        another server instance, activation or kernel, or of a binding that is not the current one, is ``stale_model``;
        the current binding not yet confirmed (or no complete model) is ``not_ready``.  A route checks before it asks
        the kernel and again before it answers: the binding may have moved on meanwhile.
        """
        if not isinstance(identity, dict):
            return "invalid_request", "the query is not an object"
        fields = ("server_instance_id", "activation_epoch", "kernel_epoch", "binding_id")
        missing = [name for name in fields if name not in identity]
        if missing:
            return "invalid_request", "the query lacks " + ", ".join(missing)
        if not isinstance(identity["binding_id"], str) or not identity["binding_id"]:
            return "invalid_request", "binding_id must be a non-empty string"
        if not isinstance(identity["server_instance_id"], str) or not all(
            isinstance(identity[name], int) and not isinstance(identity[name], bool) and identity[name] >= 0
            for name in ("activation_epoch", "kernel_epoch")
        ):
            return "invalid_request", "server_instance_id is a string and the epochs are counters"
        with self.publish.lock:
            current = self.publish.current
        same_session = (
            identity["server_instance_id"] == current.server_instance_id
            and identity["activation_epoch"] == current.activation_epoch
            and identity["kernel_epoch"] == current.kernel_epoch
        )
        if not same_session:
            return "stale_model", "the query is of another server, notebook activation or kernel"
        if identity["binding_id"] != current.binding_id:
            return "stale_model", "the query is of a binding that is not the current one"
        if not current.queryable:
            return "not_ready", "the model's binding is not confirmed yet"
        return None

    # -- formal queries: one dispatcher in front of the kernel's queue (the shared query queue) -------------------

    def _stale(self, identity: Mapping[str, Any]) -> KernelExecutionRefused | None:
        """:meth:`query_refusal` as the refusal of a ticket's send authorization."""
        refusal = self.query_refusal(identity)
        return KernelExecutionRefused(*refusal) if refusal is not None else None

    def submit_query(
        self,
        identity: Mapping[str, Any] | None,
        query: Callable[[MarimoKernel], KernelQuery],
        *,
        section_session_id: str | None = None,
        client_session: str | None = None,
        origin: Mapping[str, Any] | None = None,
    ) -> ExecutionTicket | QueryOutcome:
        """Put *query* (made for the current kernel) in the kernel's queue: its ticket, or the outcome of a refusal.

        *identity* is the query identity of ``inspection-http-1`` (``server_instance_id``, ``activation_epoch``,
        ``kernel_epoch``, ``binding_id``, ``request_id``), already checked for shape by the route; ``None`` for a query
        that names no binding (level of detail).  It is checked against the current binding now, again right before the
        send authorization (a ticket of a binding that moved on is refused, never sent) and again by
        :meth:`finish_query`.  A section query passes its *section_session_id* and the page's *client_session*: a newer
        ``request_id`` of the same (page, binding, section session) takes the place of the pending one, an older one is
        refused as ``superseded``.  *origin* (the outer request) is logged with the ticket.
        """
        if identity is not None:
            refusal = self.query_refusal(identity)
            if refusal is not None:
                return _refused(*refusal)
        kernel = self.kernel
        if kernel is None or not hasattr(kernel, "submit_query"):
            return _refused("not_ready", "no kernel")
        scope = None
        request_id = None
        if identity is not None and section_session_id is not None and client_session:
            scope = (client_session, str(identity["binding_id"]), section_session_id)
            request_id = identity.get("request_id")
        validate = (lambda: self._stale(identity)) if identity is not None else None
        try:
            return kernel.submit_query(query(kernel), section_scope=scope, request_id=request_id, validate=validate, origin=origin)
        except KernelStopped:
            return _refused("stale_model", "the kernel stopped (another notebook was opened)")

    def finish_query(self, ticket: ExecutionTicket, identity: Mapping[str, Any] | None) -> QueryOutcome:
        """The outcome of the ended *ticket*: its answer, unless the binding or the section request moved on meanwhile."""
        try:
            answer = ticket.future.result(0)
        except KernelExecutionSuperseded as error:
            return _refused("superseded", str(error))
        except KernelExecutionRefused as error:
            return _refused(error.code, str(error))
        except KernelStopped:
            return _refused("stale_model", "the kernel stopped before the query was sent (another notebook was opened)")
        except KernelExecutionCancelled as error:
            return QueryOutcome(error_code="transport_error", message=str(error), status=502, ticket=ticket)
        except Exception as error:  # noqa: BLE001 - a kernel that does not answer is a transport failure, said as such
            return QueryOutcome(error_code="transport_error", message=f"the kernel did not answer ({type(error).__name__})", status=502, ticket=ticket)
        if identity is not None:
            refusal = self.query_refusal(identity)  # the binding may have moved on while the kernel worked
            if refusal is not None:
                return _refused(*refusal)._replace(ticket=ticket)
        if not ticket.is_latest():
            return _refused("superseded", "a newer request of this section session was accepted while the kernel worked")._replace(ticket=ticket)
        return QueryOutcome(answer=answer, ticket=ticket)

    async def serve_query(
        self,
        request: Request,
        identity: Mapping[str, Any] | None,
        query: Callable[[MarimoKernel], KernelQuery],
        *,
        section_session_id: str | None = None,
    ) -> QueryOutcome:
        """Answer the HTTP *request* with *query*: :meth:`submit_query`, then wait for the ticket or the page, whichever
        ends first.

        The outer request owns only its wait.  When its client disconnects first the ticket is cancelled: a ticket still
        waiting leaves the queue (its place goes to the next), one the worker claimed but was not authorized to send is
        refused at the authorization, one already sent is carried to its end by the worker and its result dropped.
        The page's id comes from the :data:`CLIENT_SESSION_HEADER` header.
        """
        submitted = self.submit_query(
            identity,
            query,
            section_session_id=section_session_id,
            client_session=request.headers.get(CLIENT_SESSION_HEADER),
            origin={"route": request.url.path, "request_id": identity.get("request_id") if identity is not None else None},
        )
        if isinstance(submitted, QueryOutcome):
            return submitted
        ticket = submitted
        waiting = asyncio.wrap_future(ticket.future)
        watcher = asyncio.ensure_future(_disconnected(request))
        try:
            await asyncio.wait({waiting, watcher}, return_when=asyncio.FIRST_COMPLETED)
        except asyncio.CancelledError:
            ticket.cancel("route cancelled")
            raise
        finally:
            watcher.cancel()
            # (the outcome is read from the ticket below; the wrapper's own copy is marked as read)
            waiting.add_done_callback(lambda done: done.cancelled() or done.exception())
        if not waiting.done():
            effect = ticket.cancel("disconnect")
            ticket.note("outer-gone", effect=effect)  # (a sent ticket ends on the worker; nobody reads it)
            return QueryOutcome(error_code="cancelled", message="the page went away", status=499, gone=True, ticket=ticket)
        outcome = self.finish_query(ticket, identity)
        ticket.note("reply", status=outcome.status, error_code=outcome.error_code)
        return outcome

    async def resolve_query(self, request: Request, body: Any) -> tuple[int, dict]:
        """Resolve *body* (a query identity with its ``request_id``, plus ``entities`` or an ``occurrence_key``) on the
        kernel's binding: ``(HTTP status, reply)``.  The reply echoes the query identity and adds what the binding
        resolved, or the contract's ``error_code``.

        A target resolution may name its ``section_session_id`` (with ``plane_revision``): it then queues as that section
        session's request, replacing the session's pending one (see :meth:`serve_query`)."""

        def counter(value: Any) -> bool:
            return isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 9007199254740991

        def identifier(value: Any) -> bool:
            return isinstance(value, str) and bool(value)

        # Only the correlation values that are well formed are echoed (``inspection-http-1``: what the request could
        # be read for).
        valid = {
            "server_instance_id": identifier,
            "binding_id": identifier,
            "activation_epoch": counter,
            "kernel_epoch": counter,
            "request_id": counter,
            "section_session_id": identifier,
            "plane_revision": counter,
        }
        echo = {name: body[name] for name, ok in valid.items() if isinstance(body, dict) and name in body and ok(body[name])}
        refusal = self.query_refusal(body)
        if isinstance(body, dict) and not counter(body.get("request_id")):
            refusal = ("invalid_request", "request_id must be a counter (an integer from 0 to 2^53 - 1)")
        elif refusal is None and ("entities" in body) == ("occurrence_key" in body):
            # (the kernel reads entities first: a mixed query would resolve operands in a section request's place)
            refusal = ("invalid_request", "the query names either entities or an occurrence_key, exactly one of them")
        elif refusal is None and "occurrence_key" in body and not identifier(body["occurrence_key"]):
            refusal = ("invalid_request", "occurrence_key must be a non-empty string")
        elif refusal is None and "entities" in body and not (isinstance(body["entities"], list) and body["entities"]):
            refusal = ("invalid_request", "entities must be a non-empty list")
        elif refusal is None and "section_session_id" in body and ("section_session_id" not in echo or "occurrence_key" not in body):
            refusal = ("invalid_request", "a section_session_id is a non-empty string and comes with an occurrence_key")
        elif refusal is None and "plane_revision" in body and "plane_revision" not in echo:
            refusal = ("invalid_request", "plane_revision must be a counter (an integer from 0 to 2^53 - 1)")
        # All of the above is checked before the query is queued: a refused query never takes a section request's place
        # and never becomes its session's latest request.
        if refusal is not None:
            outcome = _refused(*refusal)
            return outcome.status, outcome.error(**echo)
        query = {name: body[name] for name in ("entities", "occurrence_key") if name in body}
        outcome = await self.serve_query(
            request,
            body,
            lambda kernel: kernel.binding_query(body["binding_id"], query),
            section_session_id=body.get("section_session_id"),
        )
        if outcome.error_code is not None:
            return outcome.status, outcome.error(**echo)
        answer = outcome.answer
        if not answer.get("ok"):
            code = str(answer.get("error_code") or "internal_error")
            status = 400 if code in ("invalid_request", "invalid_selection") else 500 if code == "internal_error" else 409 if code == "stale_model" else 422
            return status, {"ok": False, "error_code": code, "message": str(answer.get("message") or code), **echo}
        return 200, {**answer, **echo}

    def model_revision_reply(self, body: Mapping[str, Any]) -> tuple[int, dict[str, Any]]:
        """Answer ``/api/model/revision`` for *body*: ``(HTTP status, JSON reply)``.

        Runs off the event loop.  The revision is verified against a private copy of the binding's frozen inputs
        (declared files + effective saved parameters captured from the live kernel) and its model digest must equal
        the live binding's model digest.  A missing signature is reported immediately as not ready (manual retry);
        nothing waits for it and auto-runs.  Source changes or a model mismatch reject instead of stamping a summary.
        """
        from ..runtime.provenance import model_revision

        def counter(value: Any) -> bool:
            return isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 9007199254740991

        fields = ("server_instance_id", "activation_epoch", "kernel_epoch", "binding_id")
        echo = {name: body.get(name) for name in fields if isinstance(body, dict) and name in body}
        if isinstance(body, dict) and counter(body.get("request_id")):
            echo["request_id"] = body["request_id"]

        def refusal_reply(refusal: tuple[str, str]) -> tuple[int, dict[str, Any]]:
            code, message = refusal
            status = 400 if code == "invalid_request" else 409
            return status, {"ok": False, "error_code": code, "message": message, **echo}

        refusal = self.query_refusal(body)
        if isinstance(body, dict) and not counter(body.get("request_id")):
            refusal = ("invalid_request", "request_id must be a counter (an integer from 0 to 2^53 - 1)")
        if refusal is not None:
            return refusal_reply(refusal)

        with self.publish.lock:
            current = self.publish.current
        binding_id = current.binding_id
        notebook = self.notebook
        if notebook is None or binding_id is None:
            return refusal_reply(("not_ready", "no readable notebook and binding"))
        # Never wait for the background signature and auto-run: an unfinished signature is a manual retry prompt.
        signing = self.take_published_signing(binding_id)
        if signing is None or not signing.done.is_set():
            return refusal_reply(("not_ready", "the published model's input signature is still being computed"))
        if signing.value is None:
            return refusal_reply(("not_ready", "the published model has no readable input signature"))
        evidence = self.binding_inputs(binding_id)
        if evidence is None:
            return refusal_reply(("not_ready", "the published model has no frozen input snapshot yet"))
        if evidence.get("files") is None:
            return refusal_reply(("not_ready", "the published model's source inputs were not frozen at run start"))
        if evidence.get("saved_params") is None:
            return refusal_reply(("not_ready", "the published model's effective parameters could not be frozen"))
        if not evidence.get("mapping_complete", False):
            return refusal_reply(("not_ready", "the model's instance mapping is incomplete"))
        frozen_files = evidence["files"]

        def manifest_matches(files: tuple[tuple[str, str, str | None], ...]) -> bool:
            return files == frozen_files

        current_manifest = self._manifest_files(notebook, self.workspace)
        if current_manifest is None:
            return refusal_reply(("not_ready", "the notebook's declared inputs cannot be read"))
        if not manifest_matches(current_manifest[0]):
            return refusal_reply(("stale_model", "the notebook or its declared inputs changed since this model was published"))
        model_before = self.model_identity()
        problems = evidence.get("manifest_problems") or ()
        try:
            if problems:
                # A manifest that is already unverifiable cannot be frozen; E-02b will report its reasons, but a
                # verified answer from such a run is never accepted.
                result = model_revision(notebook, root=self.workspace)
            else:
                with tempfile.TemporaryDirectory(prefix="sca-revision-") as temporary:
                    snapshot_notebook = self._materialize_binding_inputs(evidence, Path(temporary))
                    if snapshot_notebook is None:
                        return refusal_reply(("stale_model", "the model's displayed inputs changed before they could be verified"))
                    try:
                        result = model_revision(snapshot_notebook, root=temporary)
                    except Exception as error:  # noqa: BLE001 - E-02b normally returns unverifiable
                        return 500, {"ok": False, "error_code": "internal_error", "message": f"the revision run failed ({type(error).__name__})", **echo}
        except Exception as error:  # noqa: BLE001
            return 500, {"ok": False, "error_code": "internal_error", "message": f"the revision run failed ({type(error).__name__})", **echo}

        # The binding, model or frozen source files may have changed while the revision was verified: never answer
        # for the old run.
        after = self.query_refusal(body)
        if after is not None:
            return refusal_reply(after)
        if self.model_identity() != model_before:
            return refusal_reply(("stale_model", "the model or binding changed while its revision was computed"))
        after_manifest = self._manifest_files(notebook, self.workspace)
        if after_manifest is None or not manifest_matches(after_manifest[0]):
            return refusal_reply(("stale_model", "the notebook or its declared inputs changed while its revision was computed"))
        if problems and result.status == "verified":
            return refusal_reply(("not_ready", "the model's declared inputs cannot be frozen for verification"))
        if result.status == "verified":
            live_digest = evidence.get("model_digest")
            model = result.payload.get("model") if isinstance(result.payload, Mapping) else None
            if not isinstance(live_digest, dict) or not _model_digests_match(live_digest, model):
                return refusal_reply(("stale_model", "the verified revision is not of the model currently displayed"))
        return 200, {
            "ok": True,
            **echo,
            "notebook": self._notebook_key(notebook),
            "model_revision": result.to_wire(),
        }

    def model_identity(self) -> tuple:
        """The model on the pages now: its session and preview bytes (compared by value: a republish of the same bytes
        is the same model).  An answer about the model asked for when this was another is not sent as current."""
        with self.publish.lock:
            current = self.publish.current
            return (current.server_instance_id, current.activation_epoch, current.kernel_epoch, self.latest_preview_bytes)

    def _finish_publish(self, attempt: Attempt | None, status: str, reason: str | None) -> None:
        """The settle of *attempt* is over: if the server did not take its model, say how it ended (see
        :meth:`PublishState.finish`)."""
        composite = self.publish.finish(attempt, status, reason)  # type: ignore[arg-type]
        if composite is not None:
            self.emit_state(composite)

    @staticmethod
    def _publish_failure(message: str, *, stopped: bool, setup: bool) -> tuple[str, str]:
        """How a publish the kernel reported as failed ended: ``(publish_status, reason)``."""
        if stopped:
            return "failed", "stopped"
        if setup:
            return "failed", message
        if message.startswith("ProductNotFoundError"):
            return "no_product", message
        if message.startswith("RuntimeError: publishing the preview"):
            # the POST did not come back: the server may or may not have taken it (its record says, see finish)
            return "unknown", message
        return "failed", message

    def _push_curves(self, curves: Any) -> None:
        """The notebook's wires and edges, sampled by the kernel (3D paths are not solids: the preview does not draw
        them): sent when they change."""
        if not isinstance(curves, list) or curves == (self._curves or []):
            return
        self._curves = curves
        self.emit({"type": "curves", "curves": curves})

    def _push_tag_splits(self, splits: Any) -> None:
        """The tagged entities the model's operations split, and the entities of their pieces: sent when they change."""
        if not isinstance(splits, list) or splits == (self._tag_splits or []):
            return
        self._tag_splits = splits
        self.emit({"type": "tag_splits", "splits": splits})
        self.write_snapshot()

    def _push_workplanes(self, workplanes: Any) -> None:
        """The notebook's workplanes and their frames, as the kernel computed them: sent when they change."""
        if not isinstance(workplanes, list) or workplanes == self._workplanes:
            return
        self._workplanes = workplanes
        self.emit({"type": "workplanes", "workplanes": workplanes})

    def _begin_run(self) -> None:
        """Cells are about to run because someone asked for it: report afresh.

        The dedup above is for the parameter burst, where a product-less
        notebook would repeat the same line on every slider tick.  A discrete
        run (a page command, an agent edit, a file change) is a new question:
        its failure must be told even if it repeats the last error word for
        word, or the page waits out its whole veil for an answer that never
        comes.
        """
        self._last_publish_error = ""

    @property
    def preview_url(self) -> str:
        return f"http://127.0.0.1:{self.port}/api/runtime/preview"

    @property
    def package_url(self) -> str:
        return f"http://127.0.0.1:{self.port}/api/runtime/package"

    def push_cells(self) -> None:
        """Broadcast the cells, their feature headers and the parameters."""
        kernel = self.kernel
        if kernel is None:
            return
        self._publish_cells(kernel.list_cells())

    def _publish_cells(self, cells: list[dict]) -> None:
        keys = cell_keys(cell["code"] for cell in cells)
        features: list[dict] = []
        specs: list[ParamSpec] = []
        for cell, key in zip(cells, keys):
            cell["key"] = key
            found = features_in_cell(cell["code"], key)
            cell["feature"] = found[0].slug if found else None
            cell["title"] = cell_title(cell["code"], cell["feature"])
            # code mode would turn an @app.function into a plain cell
            cell["readonly"] = cell.get("readonly", False) or _is_function_cell(cell["code"])
            features.extend(
                {"cell": cell["id"], "label": feature.slug, "kind": feature.role or "feature"}
                for feature in found
            )
            specs.extend(
                ParamSpec(**{**spec.__dict__, "cell": cell["id"]})
                for spec in parameters_in_cell(cell["code"], key)
            )
        try:
            text = self.notebook.read_text(encoding="utf-8") if self.notebook else ""
        except OSError:
            text = ""
        for number, (cell, lines) in enumerate(zip(cells, file_line_ranges(text, [c["code"] for c in cells])), start=1):
            where = f"{self.notebook}:L{lines[0]}-L{lines[1]}" if lines and self.notebook else str(self.notebook)
            cell["lines"] = list(lines) if lines else None
            cell["ref"] = f"{where} (cell {number:02d} `{cell['title']}`)"
        self.cells = cells
        self.specs = {spec.name: spec for spec in specs}
        self.emit({"type": "notebook.cells", "cells": cells})
        self.emit({"type": "notebook.features", "features": features})
        self.emit_params()
        self.write_snapshot()

    def emit_params(self) -> None:
        config = self.config
        saved = read_saved_params(config) if config is not None else {}
        variables = []
        for spec in self.specs.values():
            row = spec.to_dict()
            row["id"] = spec.name
            row["value"] = saved.get(spec.name, spec.default)
            row["modified"] = spec.name in saved and saved[spec.name] != spec.default
            variables.append(row)
        self.emit({"type": "params.schema", "vars": variables})
        self.emit({"type": "params.values", "values": {row["id"]: row["value"] for row in variables}})

    # -- webui command -> kernel operation ---------------------------------------

    def dispatch_command(self, message: dict) -> dict:
        """Translate one ui command into kernel operations. Returns an ack."""
        kind = message.get("type")
        if kind == "module.open":
            try:
                self.open_module(str(message.get("path", "")))
            except ValueError as error:
                return {"type": "error", "message": str(error)}
            return {"type": "ack", "command": kind}
        if kind == "module.close":
            self.module_path = None
            self.emit_module("close")
            return {"type": "ack", "command": kind}
        if kind == "module.save":
            self._in_thread(lambda: self.save_module(str(message.get("path", "")), str(message.get("code", ""))))
            return {"type": "ack", "command": kind}
        if kind == "module.param":
            path = str(message.get("path", ""))
            values = {str(k): v for k, v in dict(message.get("values", {})).items() if isinstance(v, (int, float, bool))}
            self._in_thread(lambda: self.set_module_params(path, values))
            return {"type": "ack", "command": kind}
        kernel = self.kernel
        if kernel is None:
            return {"type": "error", "message": "no kernel"}
        if kind == "entity.info":
            entity_id = str(message.get("entity_id", ""))
            node_id = message.get("node_id")
            model = self.model_identity()

            def lookup() -> None:
                info = kernel.entity_info(entity_id)
                if self.kernel is not kernel or self.model_identity() != model:
                    # The model changed while the kernel looked (a rebuild, another notebook): the details are of the
                    # model before.  The page is answered (its pick stops waiting) with none, so it keeps its own.
                    self.hub.broadcast({"type": "entity.info", "entity_id": entity_id, "node_id": node_id, "entity": None, "stale": True})
                    return
                self.hub.broadcast(
                    {"type": "entity.info", "entity_id": entity_id, "node_id": node_id, "entity": info}
                )

            self._in_thread(lookup)
            return {"type": "ack", "command": kind}
        if kind == "interrupt.request":
            self._stopped = True
            self._in_thread(kernel.interrupt)
            return {"type": "ack", "command": kind}
        if kind == "param.set":
            self._enqueue_params(kernel, dict(message.get("values", {})))
            return {"type": "ack", "command": kind}
        if kind == "export.request":
            self._export()
            return {"type": "ack", "command": kind}
        if kind in ("param.commit", "param.revert"):
            names = [str(name) for name in message.get("names", [])] or list(self.specs)
            self._in_thread(lambda: self._commit(kernel, names, revert=kind == "param.revert"))
            return {"type": "ack", "command": kind}

        if kind == "selection.set":
            items = [item for item in message.get("items", []) if isinstance(item, dict)]
            self._in_thread(lambda: self._set_selection(kernel, items))
            return {"type": "ack", "command": kind}

        cell = str(message.get("cell") or "")
        if kind == "cell.save":
            # Autosave: write the edit to the notebook file, do not run it.
            code = _module_code(str(message.get("code", "")))
            current = next((c["code"] for c in self.cells if c["id"] == cell), None)
            if current is None or code.strip() == _module_code(current).strip():
                return {"type": "ack", "command": kind}
            if self._conflicts(message, cell, code, current):
                return {"type": "ack", "command": kind}
            if _is_function_cell(current):
                return {
                    "type": "error",
                    "message": "this cell is an @app.function; edit it in the file or in the marimo editor",
                }

            def save() -> None:
                kernel.save_cell(cell, code)
                # Autosave persists the edit to the file and the kernel's cells; the model is rebuilt by the next run.
                # Refresh the source digest now so that run publishes the source it was actually built from.
                self.capture_source_inputs()
                self.push_cells()

            self._in_thread(save)
            return {"type": "ack", "command": kind}
        source_changed = False
        if kind == "rerun.request":
            # Header rerun (no cell) refreshes the whole notebook; a per-cell
            # rerun runs that cell and leaves its dependents stale.
            ids = [cell] if cell else [c["id"] for c in self.cells]
            if message.get("above"):
                # Every cell above this one, in notebook order (not itself).
                order = [c["id"] for c in self.cells]
                ids = order[: order.index(cell)] if cell in order else []
                if not ids:
                    return {"type": "ack", "command": kind}
            action = lambda: kernel.run_cells(ids)  # noqa: E731
        elif kind == "insert.request":
            after = message.get("after")
            source_changed = True
            action = lambda: kernel.insert_cell(str(after) if after else None)  # noqa: E731
        elif kind == "rollback.request":
            # Delete the cell (persisted to the file); marimo marks what read
            # its variables stale.
            source_changed = True
            action = lambda: kernel.delete_cell(cell)  # noqa: E731
        elif kind == "code.edit":
            code = _module_code(str(message.get("code", "")))
            current = next((c["code"] for c in self.cells if c["id"] == cell), None)
            if current is not None and code.strip() != _module_code(current).strip() and self._conflicts(message, cell, code, current):
                return {"type": "ack", "command": kind}
            if current is not None and code.strip() != _module_code(current).strip() and _is_function_cell(current):
                # marimo's code mode would turn an @app.function into a plain
                # cell; edit those in the file or in marimo's own editor.
                return {
                    "type": "error",
                    "message": "this cell is an @app.function; edit it in the file or in the marimo editor",
                }
            if current is not None and code.strip() == _module_code(current).strip():
                # Nothing to change: run the cell, never rewrite the notebook file.
                action = lambda: kernel.run_cells([cell])  # noqa: E731
            else:
                source_changed = True
                action = lambda: kernel.edit_cell(cell, code)  # noqa: E731
        else:
            return {"type": "error", "message": f"unknown command: {kind}"}

        def run() -> None:
            self._begin_run()
            result = action()
            if result.get("success") is False:
                self.hub.broadcast(
                    {"type": "status", "error": (result.get("log") or "kernel command failed")[-400:]}
                )
            kernel.wait_idle()
            # Only a genuine cell edit changed the notebook source (a code.edit, insert or rollback).  A plain rerun does
            # not rewrite the source, so it must not re-capture the disk and stamp an old kernel's model with a new file.
            if source_changed:
                self.capture_source_inputs()
            # The kernel reports a completed run for these too, but settle
            # even when it reported failure: the edit may have applied and
            # the error state is what the notebook UI must show.
            self.schedule_settle()

        self._in_thread(run)
        return {"type": "ack", "command": kind}

    def _conflicts(self, message: dict, cell: str, mine: str, current: str) -> bool:
        """The page edited a cell that changed under it: keep what is on disk.

        The page says which code its edit started from (``base``).  If the cell
        is something else now (an agent edited the file and the editor took the
        change in), writing the page's version would erase that edit, so the
        write is dropped and the page is told both versions; it shows the file's
        version and keeps its own in the log.
        """
        base = message.get("base")
        now = _module_code(current).strip()
        # A page types on: its second save still names the text it started from, which
        # its own first save has replaced since.  Only a text the editor did not write
        # over is a change made by someone else.
        mine_before = self._edited_from.setdefault(cell, set())
        if base is None or _module_code(str(base)).strip() in (now, *mine_before):
            mine_before.add(now)
            return False
        self.hub.broadcast({"type": "cell.conflict", "cell": cell, "mine": mine, "theirs": current})
        return True

    def _in_thread(self, work: Any) -> None:
        def run() -> None:
            try:
                work()
            except Exception as exc:  # surface, never crash the WS handler
                self.hub.broadcast({"type": "status", "error": str(exc)[-400:]})

        threading.Thread(target=run, name="kernel-command", daemon=True).start()

    # -- parameters --------------------------------------------------------------

    def _clean_params(self, values: dict) -> dict[str, float | int | bool]:
        """Keep the values that name a parameter, clamped and typed to it."""
        clean: dict[str, float | int | bool] = {}
        for name, raw in values.items():
            spec = self.specs.get(str(name))
            if spec is None or isinstance(raw, str):
                continue
            if spec.kind == "bool":
                clean[spec.name] = bool(raw)
                continue
            if isinstance(raw, bool):
                continue
            number = float(raw)
            if spec.min is not None:
                number = max(spec.min, number)
            if spec.max is not None:
                number = min(spec.max, number)
            clean[spec.name] = int(round(number)) if spec.kind == "int" else number
        return clean

    def _enqueue_params(self, kernel: MarimoKernel, values: dict) -> None:
        """Coalesce slider bursts: at most one rebuild in flight; newer values
        always win; one follow-up rebuild per settled gesture."""
        clean = self._clean_params(values)
        if not clean:
            return
        with self._rebuild_cond:
            self._pending_params.update(clean)
        threading.Thread(target=self._rebuild_loop, args=(kernel,), name="param-rebuild", daemon=True).start()

    def _rebuild_loop(self, kernel: MarimoKernel) -> None:
        with self._rebuild_cond:
            if self._rebuild_inflight:
                return  # the running loop will pick up our pending values
            self._rebuild_inflight = True
        try:
            while True:
                with self._rebuild_cond:
                    if not self._pending_params:
                        return
                    partial = dict(self._pending_params)
                    self._pending_params.clear()
                since = time.monotonic() - self._last_rebuild_at
                if since < self._rebuild_min_interval:
                    time.sleep(self._rebuild_min_interval - since)
                self._last_rebuild_at = time.monotonic()
                try:
                    self._apply_params(kernel, partial)
                except Exception as exc:
                    self.hub.broadcast({"type": "status", "error": str(exc)[-400:]})
        finally:
            with self._rebuild_cond:
                self._rebuild_inflight = False

    def _apply_params(self, kernel: MarimoKernel, values: dict[str, float | int | bool]) -> None:
        """Save the values, then run the cells that declare them.

        The kernel executor puts the saved values in place as those cells
        finish; marimo's dataflow marks what reads them stale, and
        ``run_until_settled`` runs exactly that.
        """
        config = self.config
        if config is None:
            raise RuntimeError("no SimpleCAD notebook is open")
        saved = read_saved_params(config)
        # A drag that pauses and is then released sends its value twice (the pause, the release): the second is
        # what the model already shows.  Rebuilding for it would run the cells that depend on child notebooks
        # again for nothing -- unless the last run failed (no model, or the model before a failing step), when the person
        # may be asking for a retry.
        if not self._last_publish_error and self.partial is None:
            values = {name: value for name, value in values.items() if saved.get(name, self.specs[name].default) != value}
            if not values:
                self.emit_params()  # keep the page's controls in step
                return
        cells: list[str] = []
        for name, value in values.items():
            spec = self.specs[name]
            if value == spec.default:
                saved.pop(name, None)  # back at the source value
            else:
                saved[name] = value
            if spec.cell not in cells:
                cells.append(spec.cell)
        write_saved_params(config, saved)
        self.emit_params()
        self.capture_param_inputs()
        kernel.run_until_settled(cells)
        self.schedule_settle()

    def _commit(self, kernel: MarimoKernel, names: list[str], *, revert: bool) -> None:
        """Write saved values into the notebook source, or drop them."""
        config = self.config
        if config is None:
            return
        saved = read_saved_params(config)
        names = [name for name in names if name in saved]
        if not names:
            return
        if not revert:
            codes = {cell["id"]: cell["code"] for cell in self.cells}
            changed: dict[str, str] = {}
            for name in names:
                spec = self.specs.get(name)
                if spec is None:
                    continue
                code = commit_value(changed.get(spec.cell, codes[spec.cell]), name, saved[name])
                if code is None:
                    self.hub.broadcast({"type": "status", "error": f"cannot write {name} into the source"})
                    return
                changed[spec.cell] = code
            for cell_id, code in changed.items():
                kernel.edit_cell(cell_id, code)
            kernel.wait_idle()
        for name in names:
            saved.pop(name, None)
        write_saved_params(config, saved)
        if revert:
            # Reverting only removes saved overrides; the notebook source is unchanged.
            self.capture_param_inputs()
            kernel.run_until_settled([self.specs[name].cell for name in names if name in self.specs])
        else:
            # The values were baked into the notebook source via edit_cell: source and saved params both changed.
            self.capture_run_inputs()
        self._begin_run()
        self.schedule_settle()

    # -- selection and the agent snapshot ----------------------------------------

    def _set_selection(self, kernel: MarimoKernel, items: list[dict]) -> None:
        """Write the viewport selection into the notebook's selection cell.

        The webuis are told at once, from here: the kernel runs scratch code
        one piece at a time, so a write that queues behind a long run (a
        publish of a big assembly takes seconds) must not hold the picture
        back.  The write itself is coalesced: while one is in flight only the
        latest selection waits, and it is the one written.
        """
        if kernel is not self.kernel:
            return  # the notebook was switched under this pick
        keep = ("kind", "entity_id", "node_id", "definition_id", "properties", "geometry")
        self.selection_items = [{key: item.get(key) for key in keep if key in item} for item in items]
        cell = next((c for c in self.cells if c["code"].lstrip().startswith(MARKER)), None)
        if cell is None and not items:
            self.write_snapshot()
            return
        code = selection_cell_code(self.selection_items)
        if cell is not None and code.strip() == cell["code"].strip():
            self.write_snapshot()
            return
        if cell is not None:
            cell["code"] = code
        else:
            self.cells.append(
                {
                    "id": PENDING_SELECTION_ID,
                    "name": "_",
                    "code": code,
                    "status": "idle",
                    "errors": [],
                    "output": None,
                    "console": [],
                    "key": "",
                    "feature": None,
                    "title": "selection",
                    "readonly": False,
                    "lines": None,
                    "ref": f"{self.notebook} (cell {len(self.cells) + 1:02d} `selection`)",
                }
            )
        self.emit({"type": "notebook.cells", "cells": self.cells})
        self.emit({"type": "selection", "items": self._selection_summary(), "variables": variable_names(self.selection_items)})
        self.write_snapshot()
        with self._selection_lock:
            self._selection_code = code
            if self._selection_busy:
                return
            self._selection_busy = True
        self._write_selection(kernel)

    def _write_selection(self, kernel: MarimoKernel) -> None:
        """Write the newest selection code into the kernel's cell; repeat while a newer one arrived."""
        try:
            while True:
                with self._selection_lock:
                    code, self._selection_code = self._selection_code, None
                    if code is None or kernel is not self.kernel:
                        # nothing (more) to write, or the notebook was switched meanwhile:
                        # a stale write must not land in the new notebook's cells
                        self._selection_code = None
                        self._selection_busy = False
                        return
                cell = next(
                    (c for c in self.cells if c["code"].lstrip().startswith(MARKER) and c["id"] != PENDING_SELECTION_ID),
                    None,
                )
                written = kernel.put_cell(code, cell_id=cell["id"] if cell else None)
                notebook = self.notebook
                # Take the bytes of this write before waiting. A later external edit is not part of the selection.
                try:
                    source = notebook.read_bytes() if written and notebook is not None else None
                except OSError:
                    source = None
                idle = kernel.wait_idle(10)
                if kernel is not self.kernel:
                    continue
                self.push_cells()
                if idle and written and source is not None:
                    self._capture_selection_source(kernel, written, code, source)
        except Exception:
            with self._selection_lock:
                self._selection_busy = False
            raise

    def _capture_selection_source(self, kernel: MarimoKernel, cell_id: str, code: str, source: bytes) -> None:
        """Only the acknowledged, executed selection changes the notebook digest for the next publish."""
        from ..runtime._marimo import parse_notebook

        cells = self.cells
        selected = next((c for c in cells if c["id"] == cell_id), None)
        if selected is None or selected["status"] != "idle" or selected.get("errors"):
            return
        if selected["code"].strip() != code.strip():
            return
        try:
            parsed = parse_notebook(source.decode("utf-8"))
        except (UnicodeError, SyntaxError):
            return
        if parsed is None:
            return
        setup = next((c.code.strip() for c in parsed.cells if c.name == "setup"), "")
        if self._setup_code != setup:
            return
        if [c.code.strip() for c in parsed.cells if c.name != "setup"] != [c["code"].strip() for c in cells]:
            return
        digest = hashlib.sha256(source).hexdigest()
        with self._run_inputs_lock:
            current = self._run_inputs
            if current is None or kernel is not self.kernel:
                return
            path = self._main_notebook_path()
            current["files"] = tuple(
                (name, role, digest if name == path else old) for name, role, old in current["files"]
            )

    def _selection_summary(self) -> list[dict]:
        names = variable_names(self.selection_items)
        return [
            {
                "variable": name,
                "kind": item.get("kind"),
                "entity_id": item.get("entity_id"),
                "node_id": item.get("node_id"),
                "definition_id": item.get("definition_id"),
            }
            for name, item in zip(names, self.selection_items)
        ]

    @property
    def snapshot_dir(self) -> Path:
        return self.workspace / ".sca-editor"

    def snapshot(self) -> dict:
        """What the person is looking at, as plain data for a coding agent."""
        selection_cell = next((c for c in self.cells if c["code"].lstrip().startswith(MARKER)), None)
        config = self.config
        saved = read_saved_params(config) if config is not None else {}
        png = self.snapshot_dir / "viewport.png"
        return {
            "workspace": str(self.workspace),
            "notebook": str(self.notebook) if self.notebook else None,
            "updated": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "selection": {
                "items": self._selection_summary(),
                "cell": {"id": selection_cell["id"], "code": selection_cell["code"]} if selection_cell else None,
                "note": "the selection cell is saved in the notebook file; read it there",
            },
            "viewport_png": str(png) if png.is_file() else None,
            "cells": [
                {
                    "id": c["id"],
                    "title": c.get("title"),
                    "status": c.get("status"),
                    "errors": c.get("errors") or [],
                }
                for c in self.cells
            ],
            "parameters": {
                name: saved.get(name, spec.default) for name, spec in self.specs.items()
            },
            "modified_parameters": sorted(saved),
            "model_revision": self.preview_revision,
            # a cell failed: the model shown is the one before it -- failed: [{cell, name, status, error}], skipped: the
            # cells after it that did not run, shown: the bodies (or product) on screen; null when the model is whole
            "partial": self.partial,
            # tagged entities the model's operations split: the pieces carry <tag>.split<i>, highlighted in the viewport
            "tag_splits": [
                {"tag": row.get("tag"), "into": row.get("into"), "op": row.get("op")} for row in self._tag_splits or []
            ],
        }

    @property
    def endpoint_url(self) -> str:
        # The record is read on this machine, so the url is always the loopback:
        # a 0.0.0.0 url is no address (and walks into proxies).
        return f"http://127.0.0.1:{self.port}"

    @property
    def endpoint_record(self) -> Path:
        """This editor's own record; editors on one workspace never share a file."""
        return self.snapshot_dir / "editors" / f"{self.instance}.json"

    def write_endpoint(self, host: str) -> None:
        """Say where this editor listens, so ``sca cell`` and other tools find it."""
        try:
            record = self.endpoint_record
            record.parent.mkdir(parents=True, exist_ok=True)
            partial = record.with_suffix(".tmp")
            partial.write_text(
                json.dumps(
                    {
                        "url": self.endpoint_url,
                        "pid": os.getpid(),
                        "workspace": str(self.workspace),
                        "instance": self.instance,
                    }
                ),
                encoding="utf-8",
            )
            os.replace(partial, record)
        except OSError:
            pass

    def remove_endpoint(self) -> None:
        """Remove this editor's record -- only its own: another editor's stays."""
        try:
            self.endpoint_record.unlink()
        except OSError:
            pass

    def write_snapshot(self) -> None:
        """Keep ``.sca-editor/snapshot.json`` current; ``sca snapshot`` reads it."""
        try:
            self.snapshot_dir.mkdir(parents=True, exist_ok=True)
            (self.snapshot_dir / "snapshot.json").write_text(
                json.dumps(self.snapshot(), indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
            )
        except OSError as error:
            print(f"[sca edit] could not write the snapshot: {error}", file=sys.stderr)

    def save_viewport(self, png: bytes) -> None:
        self.viewport_png = png
        try:
            self.snapshot_dir.mkdir(parents=True, exist_ok=True)
            (self.snapshot_dir / "viewport.png").write_bytes(png)
        except OSError as error:
            print(f"[sca edit] could not write the viewport image: {error}", file=sys.stderr)
        self.write_snapshot()

    # -- export ------------------------------------------------------------------

    def _export(self) -> None:
        """Write a product package next to the notebook: ``out/<stem>.scadpkg``.

        The editor shows previews; a package (the durable form, with the definition
        and the feature graph) takes seconds to make, so it is made when asked for.
        """
        kernel = self.kernel
        if kernel is None or self.notebook is None:
            self.hub.broadcast({"type": "status", "error": "nothing to export yet"})
            return
        self.hub.broadcast({"type": "status", "working": "building the package"})
        self._package_event.clear()
        result = kernel.publish(self.package_url, step=self.notebook.stem)
        if not result.get("ok") or not self._package_event.wait(30) or self.latest_package_bytes is None:
            self.hub.broadcast({"type": "status", "error": str(result.get("error", "the package was not made"))[-300:]})
            return
        target = self.notebook.parent / "out" / f"{self.notebook.stem}.scadpkg"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(self.latest_package_bytes)
        self.hub.broadcast({"type": "status", "exported": str(target)})


def _upstream_of(cells: list[dict]) -> dict[str, set[str]]:
    """Per cell id: the ids of the cells it (transitively) reads.

    Compiled with marimo's own cell compiler, so a name is a dependency
    exactly when marimo's dataflow says so; a cell mid-edit (its code does
    not compile) contributes no edges rather than wrong ones.
    """
    owner: dict[str, str] = {}
    refs: dict[str, frozenset[str]] = {}
    for cell in cells:
        try:
            impl = compile_cell(_module_code(cell["code"]), cell["id"])
        except Exception:
            refs[cell["id"]] = frozenset()
            continue
        refs[cell["id"]] = impl.refs
        for name in impl.defs:
            owner.setdefault(name, cell["id"])
    direct = {cid: {owner[name] for name in names if name in owner and owner[name] != cid} for cid, names in refs.items()}
    closure: dict[str, set[str]] = {}

    def walk(cid: str) -> set[str]:
        if cid not in closure:
            closure[cid] = set()  # marimo forbids cycles; the placeholder guards one anyway
            closure[cid] = set().union(*(walk(dep) | {dep} for dep in direct.get(cid, ()))) if direct.get(cid) else set()
        return closure[cid]

    return {cid: walk(cid) for cid in refs}


def _module_code(code: str) -> str:
    """marimo's code_mode compiles cell code as a MODULE: a ``return`` in the
    cell's own scope (normal in marimo's file format) is a SyntaxError there.
    Strip those — the returned expression stays in place and becomes the cell
    output — and nothing else: a ``return`` inside a function or class the
    cell defines (an ``@app.function`` cell is one) is code, not syntax.
    """
    try:
        tree = ast.parse(code)
    except (SyntaxError, ValueError):
        return code
    returns: list[ast.Return] = []

    def visit(node: ast.AST) -> None:
        for child in ast.iter_child_nodes(node):
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
                continue  # their returns are their own
            if isinstance(child, ast.Return):
                returns.append(child)
            visit(child)

    visit(tree)
    lines = code.splitlines()
    for node in sorted(returns, key=lambda r: (r.lineno, r.col_offset), reverse=True):
        line = lines[node.lineno - 1]
        before, after = line[: node.col_offset], line[node.col_offset + len("return"):]
        lines[node.lineno - 1] = before + ("pass" if node.value is None else after.lstrip())
    return "\n".join(lines)


_SKIPPED_DIRS = frozenset({"node_modules", "venv", "site-packages", "build", "dist"})


def _setup_code_of(notebook: Path) -> str | None:
    from ..runtime._marimo import parse_notebook

    try:
        parsed = parse_notebook(notebook.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, SyntaxError):
        return None
    if parsed is None:
        return None
    return next((c.code.strip() for c in parsed.cells if getattr(c, "name", None) == "setup"), "")


def _created_id(result: dict) -> str | None:
    for line in (result.get("log") or "").splitlines():
        if line.startswith("SCA-CELL "):
            return line[len("SCA-CELL "):].strip()
    return None


def _static_cells(notebook: Path) -> list[dict]:
    """The notebook's cells as the file has them, for showing before a kernel runs them."""
    from ..runtime._marimo import parse_notebook

    try:
        parsed = parse_notebook(notebook.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, SyntaxError):
        return []
    if parsed is None:
        return []
    cells = []
    for index, cell in enumerate(parsed.cells):
        if getattr(cell, "name", None) == "setup":
            continue
        cells.append(
            {
                "id": f"static-{index}",
                "name": getattr(cell, "name", None) or "_",
                "code": cell.code,
                "status": "idle",
                "errors": [],
                "output": None,
                "console": [],
                "readonly": True,  # not editable until the kernel has the cell
            }
        )
    return cells


PENDING_SELECTION_ID = "selection-pending"
"""Id of the selection cell the webuis see before the kernel has created it."""


def file_line_ranges(text: str, codes: list[str]) -> list[tuple[int, int] | None]:
    """Where each cell's code is in the notebook file (1-based, inclusive).

    *codes* are the cells' code in notebook order; they are matched to the
    cells of the file in order, so a cell whose edit is not saved yet (or a
    function cell the file spells differently) gets ``None``.
    """
    from ..runtime._marimo import parse_notebook

    try:
        notebook = parse_notebook(text)
    except SyntaxError:
        return [None] * len(codes)
    if notebook is None:
        return [None] * len(codes)
    saved = [(cell.code.strip(), cell.lineno + 1, cell.lineno + max(1, len(cell.code.splitlines()))) for cell in notebook.cells]
    ranges: list[tuple[int, int] | None] = []
    cursor = 0
    for code in codes:
        found = None
        for index in range(cursor, len(saved)):
            if saved[index][0] == code.strip():
                found = (saved[index][1], saved[index][2])
                cursor = index + 1
                break
        ranges.append(found)
    return ranges


_PARAMS_HEADER = re.compile(r"^#\s*-{2,}\s*params(?::\s*(.*?))?\s*-*\s*$", re.MULTILINE)


def cell_title(code: str, feature: str | None) -> str:
    """The step's name: its feature slug, its params header, else what it defines."""
    if feature:
        return feature
    if code.lstrip().startswith(MARKER):
        return "selection"
    header = _PARAMS_HEADER.search(code)
    if header:
        return f"params: {header.group(1)}" if header.group(1) else "params"
    try:
        body = ast.parse(code).body
    except (SyntaxError, ValueError):
        body = []
    for statement in body:
        if isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            return statement.name
        targets = (
            statement.targets if isinstance(statement, ast.Assign)
            else [statement.target] if isinstance(statement, ast.AnnAssign) else []
        )
        for target in targets:
            if isinstance(target, ast.Name) and not target.id.startswith("_"):
                return target.id
    for line in code.splitlines():
        if line.strip().startswith("#"):
            text = line.strip().lstrip("#").strip(" -")
            if text:
                return text[:40]
    return "cell"


def _is_function_cell(code: str) -> bool:
    """Whether the cell is one ``def``/``class`` (an ``@app.function`` cell)."""
    try:
        body = ast.parse(code).body
    except (SyntaxError, ValueError):
        return False
    return len(body) == 1 and isinstance(body[0], (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))


def _partial_header(text: str | None) -> dict | None:
    """The ``X-Preview-Partial`` header of a published preview: what failed and what the model shown is (else ``None``)."""
    if not text:
        return None
    try:
        partial = json.loads(text)
    except ValueError:
        return None
    return partial if isinstance(partial, dict) else None


def create_app(state: WorkspaceState) -> Starlette:
    hub = state.hub

    async def health(request: Request) -> JSONResponse:
        return JSONResponse(
            {
                "ok": True,
                "instance": state.instance,
                "workspace": str(state.workspace),
                "notebook": state.notebook.name if state.notebook else None,
                "kernel": state.kernel is not None and state.kernel.alive,
            }
        )

    async def push_preview(request: Request) -> JSONResponse:
        """The kernel hands over the preview of the model it just built.

        The bytes go to every page in one binary frame with the ``preview`` event
        (see :func:`.ws.preview_frame`) and are kept for pages that join late;
        ``GET /api/preview/latest`` still serves them to agents and tools.
        """
        # The publish this POST belongs to is fixed here, before its body is awaited: a kernel of an older activation
        # or kernel epoch, or an attempt a later settle replaced, changes nothing (checked again under the lock).
        token = request.query_params.get("publish")
        attempt = Attempt.parse(token) if token is not None else None
        if token is not None and attempt is None:
            return JSONResponse({"ok": False, "error_code": "invalid_request", "error": "bad publish token"}, status_code=400)
        stale = JSONResponse(
            {"ok": False, "error_code": "stale_model", "error": "this publish was superseded (another notebook or kernel)"},
            status_code=410,  # (not 409: the kernel answers a 409 by sending the whole model again)
        )
        if attempt is not None and not state.publish.is_current(attempt):
            return stale
        body = await request.body()
        if not body:
            return JSONResponse({"ok": False, "error": "empty preview"}, status_code=400)
        arrived = time.perf_counter()
        partial = _partial_header(request.headers.get("X-Preview-Partial"))
        try:
            envelope = state.accept_publish(attempt, bytes(body), partial, request.headers.get("X-Live-Step", ""))
        except PreviewError as error:
            return JSONResponse({"ok": False, "error": str(error)}, status_code=400)
        except KeyError as missing:
            # Parts the kernel left out are not here (the server was given another model since): it sends them all.
            return JSONResponse({"ok": False, "missing": missing.args[0]}, status_code=409)
        if envelope is None:
            return stale
        # The pages have the model.  Filing it on disk (and the snapshot an agent reads) wait for nothing: the kernel
        # that posted it is released now and goes on.
        hub.broadcast({"type": "status", "error": ""})  # the model is fine again: clear a stale "no product yet"
        signed = state.take_signing()
        bound = envelope.get("state") or {}
        if (
            signed is not None
            and partial is None
            and bound.get("publish_status") == "complete"
            and isinstance(bound.get("binding_id"), str)
        ):
            state.register_publish_signing(bound["binding_id"], signed)
        threading.Thread(
            target=state.after_publish,
            # the model before a failing step is not filed: a restart restores only a whole model
            args=(arrived, len(body), signed, None if partial else state.latest_preview_bytes),
            name="after-publish",
            daemon=True,
        ).start()
        binding = (
            # the binding the server gave this model: the kernel binds the scene it posted under it (E-02c)
            {name: bound.get(name) for name in ("binding_id", "server_instance_id", "activation_epoch", "kernel_epoch")}
            if bound.get("binding_status") in ("pending", "ready")
            else {}
        )
        return JSONResponse({"ok": True, "revision": envelope["revision"], **binding})

    async def latest_preview(request: Request) -> Response:
        """The freshest preview bytes; ``X-Sca-Preview-State`` is the publish state of exactly these bytes (without the
        plan, which ``/api/preview/state`` gives)."""
        with state.publish.lock:
            data = state.latest_preview_bytes
            current = state.publish.current.to_wire()
        if data:
            current["plan"] = None
            return Response(
                content=data,
                media_type="application/vnd.simplecad.preview",
                headers={"X-Sca-Preview-State": json.dumps(current, ensure_ascii=True, separators=(",", ":"))},
            )
        return JSONResponse({"error": "no preview published yet"}, status_code=404)

    async def preview_state(request: Request) -> JSONResponse:
        """The current publish state, plan included (what a page reconnecting is sent first)."""
        return JSONResponse(state.publish.current.to_wire())

    async def model_revision(request: Request) -> JSONResponse:
        """The stable revision (E-02b) of the model the current binding names (IA-05's minimal transport).

        The request carries the current inspection identity and a page-monotonic ``request_id``.  The revision is
        computed for the open notebook with the saved parameters, after the binding's publish signature is known;
        it is returned only if the signature, preview model and binding identity are unchanged across the computation.
        """
        try:
            body = await request.json()
        except ValueError:
            return JSONResponse({"ok": False, "error_code": "invalid_request", "message": "the body is not JSON"}, status_code=400)
        if not isinstance(body, dict):
            return JSONResponse({"ok": False, "error_code": "invalid_request", "message": "the body is not an object"}, status_code=400)
        status, reply = await asyncio.to_thread(state.model_revision_reply, body)
        return JSONResponse(reply, status_code=status)

    async def resolve_binding(request: Request) -> JSONResponse:
        """What the current binding resolves a query's instances and entities to (E-02c): the query identity of
        ``inspection-http-1`` plus ``entities`` (measurement operands) or ``occurrence_key`` (a section target).  The
        formal measure and section routes resolve the same way inside the kernel; this one says what they would get."""
        try:
            body = await request.json()
        except ValueError:
            return JSONResponse({"ok": False, "error_code": "invalid_request", "message": "the body is not JSON"}, status_code=400)
        status, reply = await state.resolve_query(request, body)
        return JSONResponse(reply, status_code=status)

    async def measure(request: Request) -> Response:
        """Validate before enqueueing. Measurements never join a replaceable section scope."""
        try:
            body = await request.json()
        except ValueError:
            return JSONResponse({"ok": False, "error_code": "invalid_request", "message": "the body is not JSON"}, status_code=400)

        async def serve(identity: dict) -> QueryOutcome:
            return await state.serve_query(request, identity, lambda kernel: kernel.measure_query(identity))

        status, reply = await query_measurements(body, serve)
        if reply is None:
            return Response(status_code=status)
        return JSONResponse(reply, status_code=status)

    async def section_contours(request: Request) -> Response:
        """Only a valid section can replace pending work for this page, binding and interaction."""
        try:
            body = await request.json()
        except ValueError:
            return JSONResponse({"ok": False, "error_code": "invalid_request", "message": "the body is not JSON"}, status_code=400)

        async def serve(section: dict) -> QueryOutcome:
            return await state.serve_query(
                request, section, lambda kernel: kernel.section_query(section),
                section_session_id=section["section_session_id"],
            )

        status, reply = await query_section(body, serve)
        if reply is None:
            return Response(status_code=status)
        return JSONResponse(reply, status_code=status)

    async def refine_preview(request: Request) -> Response:
        """Level of detail: the parts a page sees up close, tessellated again by the kernel at the tolerances it asks
        for (``{"keys": [...], "linear": mm, "angular": rad}``), as an encoded preview with no nodes.  The parts keep
        their keys and entities; a page swaps their triangles and edge lines in place."""
        try:
            body = await request.json()
            keys = [str(key) for key in body["keys"]][:64]
            linear = float(body["linear"])
            angular = float(body["angular"])
        except (KeyError, TypeError, ValueError):
            return JSONResponse({"ok": False, "error": "expected keys, linear and angular"}, status_code=400)
        # finer than this costs more triangles than any screen shows
        if not (0.005 <= linear <= 10.0 and 0.02 <= angular <= 1.0) or not keys:
            return JSONResponse({"ok": False, "error": "tolerance out of range"}, status_code=400)
        # Part keys name their geometry (a digest of the solid): an answer that comes after the model changed is still
        # right for every key it carries, so this query names no binding.  The page going away cancels it.
        outcome = await state.serve_query(request, None, lambda kernel: kernel.refine_query(keys, linear, angular))
        if outcome.gone:
            return Response(status_code=499)
        if outcome.error_code is not None:
            return JSONResponse({"ok": False, "error": outcome.message}, status_code=outcome.status)
        if outcome.answer is None:
            return JSONResponse({"ok": False, "error": "the kernel has no preview"}, status_code=409)
        return Response(outcome.answer, media_type="application/octet-stream")

    async def push_package(request: Request) -> JSONResponse:
        """The kernel hands over a full package, made because an export asked for it."""
        body = await request.body()
        if not body:
            return JSONResponse({"ok": False, "error": "empty package"}, status_code=400)
        state.latest_package_bytes = bytes(body)
        state._package_event.set()
        return JSONResponse({"ok": True})

    async def latest_package(request: Request) -> Response:
        """The package last made for an export."""
        if state.latest_package_bytes:
            return Response(
                content=state.latest_package_bytes,
                media_type="application/vnd.simplecad.scadpkg",
                headers={"Content-Disposition": 'inline; filename="latest.scadpkg"'},
            )
        return JSONResponse({"error": "no package made yet"}, status_code=404)

    async def api_cells(request: Request) -> JSONResponse:
        """The open notebook's cells, with their state (for ``sca cell ls``)."""
        report = await asyncio.to_thread(state.cells_report)
        return JSONResponse(report)

    async def api_cell_command(request: Request) -> JSONResponse:
        op = request.path_params["op"]
        try:
            body = json.loads(await request.body() or b"{}")
        except json.JSONDecodeError:
            return JSONResponse({"error": "body is not JSON"}, status_code=400)
        report = await asyncio.to_thread(state.cell_command, op, body if isinstance(body, dict) else {})
        status = 409 if str(report.get("error", "")).startswith("conflict") else 400 if "error" in report else 200
        return JSONResponse(report, status_code=status)

    async def features_specs(request: Request) -> JSONResponse:
        """The operations a person can add with a button, as typed forms (see features.py)."""
        from .features import catalog

        return _revalidated(request, catalog())

    async def features_state(request: Request) -> JSONResponse:
        """The features of the open notebook, its bodies, the product, and the defaults a form opens with."""
        return JSONResponse(await asyncio.to_thread(state.features.snapshot))

    async def features_command(request: Request) -> JSONResponse:
        """``{op: add|edit|delete|use_as_product|set_connectors|ref_status|ref_repair|undo|redo, ...}``: one GUI command."""
        from .gui_features import GuiError

        try:
            body = json.loads(await request.body() or b"{}")
        except json.JSONDecodeError:
            return JSONResponse({"ok": False, "error": "body is not JSON"}, status_code=400)
        body = body if isinstance(body, dict) else {}
        op = str(body.get("op", ""))
        handler = {
            "add": state.features.add,
            "edit": state.features.edit,
            "delete": state.features.delete,
            "use_as_product": state.features.use_as_product,
            "set_connectors": state.features.set_connectors,
            "ref_status": state.features.ref_status,
            "ref_repair": state.features.ref_repair,
            "undo": lambda _request: state.features.undo(),
            "redo": lambda _request: state.features.redo(),
        }.get(op)
        if handler is None:
            return JSONResponse({"ok": False, "error": f"unknown operation {op!r}"}, status_code=400)
        try:
            result = await asyncio.to_thread(handler, body)
        except GuiError as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=409 if exc.conflict else 400)
        except ValueError as exc:  # a request the registry refuses (FeatureError, SketchError, AssemblyError) is the person's to fix
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
        return JSONResponse(result)

    async def sketch_op(request: Request) -> JSONResponse:
        """``{sketch, op, args}`` -> ``{ok, sketch, created, removed, ...}``: one SDK sketch edit (``<op>_rsketch``) on a document."""
        from .sketch_doc import SketchError, apply_edit

        try:
            body = json.loads(await request.body() or b"{}")
        except json.JSONDecodeError:
            return JSONResponse({"ok": False, "error": "body is not JSON"}, status_code=400)
        body = body if isinstance(body, dict) else {}
        try:
            args = dict(body.get("args") or {})
            if "from_sketch" in args:  # project: name another sketch feature of this notebook as the source
                source = state.features.sketch_document(str(args.pop("from_sketch")))
                if source is None:
                    return JSONResponse({"ok": False, "error": "from_sketch: there is no such sketch feature in this notebook"}, status_code=400)
                args["source_doc"] = source
            result = await asyncio.to_thread(apply_edit, body.get("sketch") or {}, str(body.get("op", "")), args)
        except SketchError as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
        return JSONResponse({"ok": True, **result})

    async def assembly_parts(request: Request) -> JSONResponse:
        """The part notebooks of the workspace; ``?path=`` adds the connectors that one part declares."""
        from ..runtime.workspace import scan_workspace
        from .assembly_doc import connectors_of

        rows = [{"path": entry.path, "name": Path(entry.path).stem, "kind": entry.kind} for entry in scan_workspace(state.workspace) if entry.kind == "part"]
        wanted = request.query_params.get("path")
        if wanted:
            target = (state.workspace / wanted).resolve()
            if state.workspace.resolve() not in target.parents or target.suffix != ".py" or not target.is_file():
                return JSONResponse({"ok": False, "error": "not a notebook of this workspace"}, status_code=400)
            try:
                connectors = await asyncio.to_thread(connectors_of, target)
            except Exception as exc:  # noqa: BLE001 - the part may not run; say why
                return JSONResponse({"ok": False, "error": f"{type(exc).__name__}: {str(exc)[-300:]}"}, status_code=400)
            return JSONResponse({"ok": True, "path": wanted, "connectors": connectors})
        return JSONResponse({"ok": True, "parts": rows})

    async def sketch_solve(request: Request) -> JSONResponse:
        """Solve a sketch document without recording anything (a canvas calls this at every drag step)."""
        from .sketch_doc import SketchError, solve

        try:
            body = json.loads(await request.body() or b"{}")
        except json.JSONDecodeError:
            return JSONResponse({"ok": False, "error": "body is not JSON"}, status_code=400)
        try:
            result = await asyncio.to_thread(solve, body.get("sketch") if isinstance(body, dict) else {})
        except SketchError as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
        return JSONResponse({"ok": True, **result})

    async def sdk_index(request: Request) -> JSONResponse:
        """The SDK's public API (names and parameters), for the cell editor's completion."""
        from .apiindex import build_index

        return _revalidated(request, build_index())

    async def workspace_list(request: Request) -> JSONResponse:
        """The SimpleCAD notebooks of the workspace."""
        current = state.notebook.relative_to(state.workspace).as_posix() if state.notebook else None
        rows = [
            {
                "name": Path(entry.path).stem,
                "path": entry.path,
                "entry": True,
                "kind": entry.kind,
                "id": entry.id,
                "uses": list(entry.uses),
                "current": entry.path == current,
                "error": entry.error,
            }
            for entry in scan_workspace(state.workspace)
        ]
        return JSONResponse({"notebooks": rows, "modules": state.modules()})

    async def workspace_open(request: Request) -> JSONResponse:
        """Switch the active notebook (restarts the kernel)."""
        try:
            message = json.loads(await request.body())
            rel_path = str(message["path"])
        except Exception:
            return JSONResponse({"ok": False, "error": "body must be {path}"}, status_code=400)

        try:
            target = state.resolve_notebook(rel_path)
        except ValueError as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
        generation = state.reserve_switch()
        state.announce_opening(target)

        def run() -> None:
            try:
                state.open_notebook(rel_path, generation)
            except Exception as exc:
                hub.broadcast({"type": "status", "error": f"open failed: {exc}"})

        threading.Thread(target=run, name="notebook-open", daemon=True).start()
        return JSONResponse({"ok": True, "opening": rel_path})

    async def workspace_new(request: Request) -> JSONResponse:
        """Write a new notebook from a template, then open it."""
        try:
            message = json.loads(await request.body())
            path = create_notebook(
                state.workspace, str(message["name"]), str(message.get("kind", "part"))
            )
        except (FileExistsError, ValueError) as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
        rel_path = path.relative_to(state.workspace).as_posix()

        generation = state.reserve_switch()
        state.announce_opening(path)

        def run() -> None:
            try:
                state.open_notebook(rel_path, generation)
                hub.broadcast({"type": "status", "created": rel_path})
            except Exception as exc:
                hub.broadcast({"type": "status", "error": f"open failed: {exc}"})

        threading.Thread(target=run, name="notebook-new", daemon=True).start()
        return JSONResponse({"ok": True, "created": rel_path})

    async def workspace_delete(request: Request) -> JSONResponse:
        """Delete a notebook of the workspace: it is moved to ``.sca-editor/trash/`` (recoverable), not erased.

        The open notebook is closed by opening another one first; the only notebook of the workspace is refused (there
        would be nothing to open: create another first).
        """
        try:
            message = json.loads(await request.body())
            rel_path = str(message["path"])
            target = state.resolve_notebook(rel_path)
        except (KeyError, TypeError, json.JSONDecodeError):
            return JSONResponse({"ok": False, "error": "body must be {path}"}, status_code=400)
        except ValueError as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
        others = [entry.path for entry in scan_workspace(state.workspace) if entry.kind and entry.path != rel_path]
        is_open = state.notebook is not None and state.notebook.resolve() == target
        if is_open and not others:
            return JSONResponse(
                {"ok": False, "error": f"{rel_path} is the only notebook of the workspace: create another before deleting it"},
                status_code=400,
            )
        trash = state.snapshot_dir / "trash"
        trash.mkdir(parents=True, exist_ok=True)
        kept = trash / f"{time.strftime('%Y%m%d-%H%M%S')}-{target.name}"
        where = kept.relative_to(state.workspace).as_posix()

        def remove() -> None:
            target.replace(kept)
            hub.broadcast({"type": "workspace.changed"})
            hub.broadcast({"type": "status", "info": f"deleted {rel_path} (kept in {where})"})

        if not is_open:
            remove()
            return JSONResponse({"ok": True, "deleted": rel_path, "trash": where})
        # the open notebook: open another first (the kernel must not keep running on a file that is gone), then move it
        generation = state.reserve_switch()
        state.announce_opening(state.workspace / others[0])

        def run() -> None:
            try:
                state.open_notebook(others[0], generation)
                remove()
            except Exception as exc:
                hub.broadcast({"type": "status", "error": f"delete failed: {exc}"})

        threading.Thread(target=run, name="notebook-delete", daemon=True).start()
        return JSONResponse({"ok": True, "deleting": rel_path, "opening": others[0], "trash": where})

    async def studio_select(request: Request) -> JSONResponse:
        """Webui reports the viewport selection; agents read it back."""
        try:
            message = json.loads(await request.body())
        except (json.JSONDecodeError, UnicodeDecodeError):
            return JSONResponse({"ok": False, "error": "invalid json"}, status_code=400)
        state.selection = message if isinstance(message, dict) else {"value": message}
        state.emit({"type": "selection", **state.selection})
        return JSONResponse({"ok": True})

    async def viewport_image(request: Request) -> JSONResponse:
        """The webui posts what the viewport shows (PNG) when the selection changes."""
        body = await request.body()
        if not body.startswith(b"\x89PNG"):
            return JSONResponse({"ok": False, "error": "body must be a PNG"}, status_code=400)
        await asyncio.to_thread(state.save_viewport, bytes(body))
        return JSONResponse({"ok": True})

    async def snapshot(request: Request) -> JSONResponse:
        """Agent-facing: the selection (as ql code in the notebook), the cells' state, the viewport image path."""
        return JSONResponse(state.snapshot())

    async def studio_selected(request: Request) -> JSONResponse:
        """Agent-facing read: what does the human have selected right now?"""
        return JSONResponse({"selected": state.selection, "notebook": state.notebook.name if state.notebook else None})

    async def ws_endpoint(websocket) -> None:
        await hub.connect(websocket)
        await websocket.send_json(state.hello())
        modelled = False
        for envelope in state.replay():
            frame = state.full_preview_frame(envelope)
            if frame is not None:
                await websocket.send_bytes(frame)  # a page that joins late is given the model itself
                hub.set_known(websocket, state.latest_keys)
                modelled = True
            else:
                await websocket.send_json(envelope)
        if not modelled and state.publish.current.activation_epoch > 0:
            # no model to send (none yet, or the publish failed): the page still learns the session and why
            await websocket.send_json(state.state_envelope())
        settled = state.settled_error()
        if getattr(getattr(state, "ai_studio", None), "frozen", False):
            # A diagnostic session deliberately publishes no new model. End the
            # page's loading wait, including when a client reconnects later.
            await websocket.send_json({"type": "status", "info": state.ai_studio.frozen_status})
        elif settled is not None:
            await websocket.send_json(settled)
        try:
            while True:
                message = await websocket.receive_json()
                try:
                    if isinstance(message, dict) and message.get("type") == "preview.resync":
                        # The page lacks a part its delta named: it is given the whole model.
                        frame = state.full_preview_frame(state.latest.get("preview", {"type": "preview"}), "resync")
                        if frame is not None:
                            await websocket.send_bytes(frame)
                            hub.set_known(websocket, state.latest_keys)
                    elif isinstance(message, dict) and str(message.get("type", "")).endswith(
                        (".set", ".request", ".edit", ".commit", ".revert", ".save", ".open", ".close", ".param", ".info")
                    ):
                        if hasattr(state, "ai_studio"):
                            await websocket.send_json({"type": "error", "message": state.ai_studio.read_only_message})
                            continue
                        ack = await asyncio.to_thread(state.dispatch_command, message)
                        await websocket.send_json(ack)
                    else:
                        await websocket.send_json({"type": "echo", "message": message})
                except Exception as exc:  # one bad command must not kill the socket
                    await websocket.send_json({"type": "error", "message": str(exc)[-300:]})
        except WebSocketDisconnect:
            hub.disconnect(websocket)

    routes = [
        Route("/api/health", health),
        Route("/api/runtime/preview", push_preview, methods=["POST"]),
        Route("/api/preview/latest", latest_preview, methods=["GET"]),
        Route("/api/preview/state", preview_state, methods=["GET"]),
        Route("/api/model/revision", model_revision, methods=["POST"]),
        Route("/api/preview/refine", refine_preview, methods=["POST"]),
        Route("/api/binding/resolve", resolve_binding, methods=["POST"]),
        Route("/api/measure", measure, methods=["POST"]),
        Route("/api/section/contours", section_contours, methods=["POST"]),
        Route("/api/runtime/package", push_package, methods=["POST"]),
        Route("/api/package/latest", latest_package, methods=["GET"]),
        Route("/api/sdk", sdk_index, methods=["GET"]),
        Route("/api/cells", api_cells, methods=["GET"]),
        Route("/api/cells/{op}", api_cell_command, methods=["POST"]),
        Route("/api/features/specs", features_specs, methods=["GET"]),
        Route("/api/sketch/solve", sketch_solve, methods=["POST"]),
        Route("/api/sketch/op", sketch_op, methods=["POST"]),
        Route("/api/assembly/parts", assembly_parts, methods=["GET"]),
        Route("/api/features", features_state, methods=["GET"]),
        Route("/api/features", features_command, methods=["POST"]),
        Route("/api/workspace", workspace_list, methods=["GET"]),
        Route("/api/workspace/open", workspace_open, methods=["POST"]),
        Route("/api/workspace/new", workspace_new, methods=["POST"]),
        Route("/api/workspace/delete", workspace_delete, methods=["POST"]),
        Route("/api/studio/select", studio_select, methods=["POST"]),
        Route("/api/studio/selected", studio_selected, methods=["GET"]),
        Route("/api/studio/viewport", viewport_image, methods=["POST"]),
        Route("/api/snapshot", snapshot, methods=["GET"]),
        WebSocketRoute("/ws", ws_endpoint),
    ]
    if hasattr(state, "ai_studio"):
        routes = state.ai_studio.routes(routes)
        from .ai_edit import desktop
        chooser = desktop.attach(state, routes)
    app = Starlette(routes=routes)
    if hasattr(state, "ai_studio"):
        if chooser is not None:
            app.add_middleware(desktop.SwitchGuard, chooser=chooser)
        from .ai_edit.studio import LoopbackOnly
        app.add_middleware(LoopbackOnly, port=state.port, inspection=getattr(state,"inspection_only",False))
    if DIST_DIR.is_dir():
        app.mount("/", _WebUI(directory=DIST_DIR, html=True), name="webui")
    return app


def _revalidated(request: Request, payload: Any) -> Response:
    """A large JSON answer the page may keep, but must check: it is fetched again (or a 304 is answered) on every load,
    so an editor updated in place never serves a page its old catalog (an ``max-age`` kept a changed default for an hour)."""
    body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    tag = '"' + hashlib.sha256(body).hexdigest()[:20] + '"'
    headers = {"Cache-Control": "no-cache", "ETag": tag}
    if request.headers.get("if-none-match") == tag:
        return Response(status_code=304, headers=headers)
    return Response(body, media_type="application/json", headers=headers)


class _WebUI(StaticFiles):
    """The built web UI. The page itself is never cached (a rebuilt UI must load on the next visit); its assets carry
    content hashes in their names and may be."""

    async def get_response(self, path: str, scope: Any) -> Response:
        response = await super().get_response(path, scope)
        if path in ("", ".", "index.html") or path.endswith(".html"):
            response.headers["Cache-Control"] = "no-cache"
        return response


def serve_workspace(
    workspace: Path,
    *,
    host: str,
    port: int,
    open_browser: bool,
    notebook: Path | None = None,
) -> int:
    offline = bool(os.environ.get("SCA_OFFLINE_FIXTURE"))
    if offline:
        if host != "127.0.0.1":
            raise ValueError("Offline samples require a loopback address")
        # The optional desktop extension is installed only in a dedicated workspace.
        from importlib.util import find_spec

        if find_spec(f"{__package__}.ai_edit") is None:
            raise RuntimeError("Offline samples require a desktop deployment from tools/ai-edit")
        from .ai_edit.host_budget import protect, describe
        protect()
    workspace = workspace.expanduser().resolve()
    if not workspace.is_dir():
        print(f"[sca edit] workspace directory does not exist: {workspace}", file=sys.stderr)
        return 2

    # Bind here, not in uvicorn: port 0 asks the system for a free one, and the socket that holds
    # it is the one served on, so nothing can take the port between choosing and listening.
    sock = socket.socket(socket.AF_INET6 if ":" in host else socket.AF_INET, socket.SOCK_STREAM)
    try:
        if sys.platform != "win32":  # there it would let another process share the port
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((host, port))
    except OSError as error:
        sock.close()
        print(f"[sca edit] cannot listen on {host}:{port}: {error}", file=sys.stderr)
        return 1
    port = sock.getsockname()[1]

    state = WorkspaceState(workspace, notebook)
    state.port = port
    if offline:
        from .ai_edit.service import OfflineEditor
        state.inspection_only = os.environ.get('SCA_OFFLINE_INSPECT')=='1'
        state.ai_studio = OfflineEditor(state)
        print("SCA_BUDGET_OPEN", json.dumps(describe()), flush=True)
    app = create_app(state)
    config = uvicorn.Config(app, host=host, port=port, log_level="warning")
    if hasattr(state, "ai_studio"):
        # Drain disconnected transports for a bounded interval only after
        # OfflineEditor.close has cancelled work and joined worker threads.
        config.timeout_graceful_shutdown = 12
    server = uvicorn.Server(config)

    original_startup = server.startup

    async def startup(sockets=None):
        await original_startup(sockets)
        hub = state.hub
        hub.attach_loop(asyncio.get_running_loop())
        print(f"[sca edit] workspace {state.workspace}")
        state.write_endpoint(host)
        # One line a launcher can parse: where the editor really listens and which one it is.
        print(
            "SCA_EDITOR_READY "
            + json.dumps(
                {
                    "url": state.endpoint_url,
                    "instance": state.instance,
                    "workspace": str(state.workspace),
                    "pid": os.getpid(),
                }
            ),
            flush=True,
        )
        if hasattr(state, "ai_studio"):
            # This session is published from frozen BReps only. Never let the
            # ordinary host kernel/watchers load the staged or applied Python.
            stop_file = os.environ.get("SCA_OFFLINE_STOP")
            if stop_file and Path(stop_file) == Path(os.environ["USERPROFILE"]) / "stop-editor":
                def watch_offline_stop():
                    while not state._shutdown.wait(0.3):
                        if Path(stop_file).is_file():
                            server.should_exit = True
                            return
                threading.Thread(target=watch_offline_stop,name="offline-stop",daemon=True).start()
            if open_browser:
                webbrowser.open(f"http://127.0.0.1:{port}/")
            return
        threading.Thread(target=state._watch_workspace, name="workspace-watch", daemon=True).start()

        if state.notebook is None:
            print("[sca edit] no SimpleCAD notebook found in the workspace", file=sys.stderr)
            hub.broadcast({"type": "status", "error": "no SimpleCAD notebook in the workspace; create one"})
        else:
            def boot() -> None:
                try:
                    assert state.notebook is not None
                    state.start_kernel(state.notebook)
                except Exception as exc:
                    print(f"[sca edit] kernel boot failed: {exc}", file=sys.stderr)
                    hub.broadcast({"type": "status", "error": f"kernel boot failed: {exc}"})
                    return
                kernel = state.kernel
                if kernel is not None:  # None: a notebook was opened meanwhile
                    print(f"[sca edit] marimo kernel ready on {kernel.marimo_url}")
                state.watch_kernel()

            threading.Thread(target=boot, name="kernel-boot", daemon=True).start()

        print(f"[sca edit] serving http://{host}:{port}/")
        if open_browser:
            threading.Thread(
                target=webbrowser.open, args=(f"http://127.0.0.1:{port}/",), daemon=True
            ).start()

    server.startup = startup

    original_shutdown = server.shutdown

    async def shutdown(sockets=None):
        state._shutdown.set()
        if hasattr(state, "ai_studio") and hasattr(state.ai_studio,"close"):
            await asyncio.to_thread(state.ai_studio.close)
        state.remove_endpoint()
        if state.kernel is not None:
            state.kernel.stop()
        await original_shutdown(sockets=sockets)

    server.shutdown = shutdown
    try:
        server.run(sockets=[sock])
    finally:
        if offline:
            print("SCA_BUDGET_END", json.dumps(describe()), flush=True)
    return 0
