"""The stable revision of a notebook's model: what it was built from, checked, and digested.

A record saved against a model (an inspection with its annotations) must be reopened only on the same model.  The
revision says "same model" across kernel restarts, server restarts and machines; it is not a session id.  Policy
(design: docs/designs/zxr.md, section 3.5, "frozen declared inputs"):

* the **declared manifest** is found statically: the notebook, the local modules its code imports (as
  :func:`.deps.local_modules` finds them), the notebooks it runs with a literal ``use("...")`` and, recursively, what
  those import and run, and every notebook's ``[tool.simplecadapi] inputs``.  Each file is named by its path relative
  to a root (the workspace) and digested (SHA-256 of its bytes);
* the notebook is then **run once without the cell cache**, with the values the editor saved for it and the given
  overrides applied as the editor kernel applies them (``run_notebook(saved=True)``), and what the run reports it depended on (local modules,
  ``use`` children and theirs: :attr:`.runner.NotebookRun.dependencies`) must lie inside the manifest; the manifest
  is digested again after the run and must not have changed;
* the **revision** digests, in canonical JSON: the notebook's logical id and path, the manifest (paths, roles,
  digests), the parameters as that same run held them (the saved values, the overrides, and each parameter's value
  read back from the run, so the parameters and the geometry come from one run), the SDK and contract versions, and the model the run produced (every occurrence's path,
  definition and placement, and the geometry-interface fingerprint of every definition's solid).  A dependency edit
  changes the revision even when the geometry is the same.

The solid is digested with :func:`~simplecadapi.artifacts.geometry_interface.geometry_interface_fingerprint` (topology
and geometry quantized at the default tolerance profile), not with its BRep bytes: the same solid's BRep differs by
the last bit of some coordinates depending on whether it was built in this process, restored from the cell cache or
built by a worker process, and a BRep round trip is not idempotent, so a byte digest would give one model several
revisions.

A model is **unverifiable** (no revision is given, with the reasons) when the notebook itself is missing or has no
valid ``[tool.simplecadapi]`` table, or when the manifest cannot be complete: a ``use``
with a computed path, a dynamic import (``importlib``, ``__import__``, ``runpy``), a file outside the root or missing,
a dependency the run reported that is not declared, a file that changed during the run, a run that failed or made no
product, an override that is not plain data, or an SDK whose version cannot be told.  Reads a notebook makes with
``open()`` or another library are not traced: declare such files as ``inputs``.

:func:`check_record_revision` is the gate a formal record import uses: same revision, different revision, a current
model that cannot be verified, or a record that only carries the old preview signature.
"""

from __future__ import annotations

import argparse
import ast
import hashlib
import json
import re
import sys
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from ..artifacts.canonical import canonical_bytes
from ..build.keys import generator_profile
from .config import NotebookConfig, read_notebook_config
from .deps import input_files, local_modules, use_calls

REVISION_FORMAT = "simplecadapi.model-revision"
REVISION_VERSION = 1
_REVISION = re.compile(r"sha256:[0-9a-f]{64}")
_UNKNOWN_VERSION = "0.0.0+local"  # what generator_profile reports when the distribution's version cannot be read
_GEOMETRY_PROFILE = "simplecad-default"  # the fingerprint's tolerance: part of revision format 1

Role = Literal["notebook", "module", "input"]


@dataclass(frozen=True)
class Problem:
    """Why a model cannot get a stable revision (``file`` relative to the root when it has one)."""

    code: str
    message: str
    file: str | None = None

    def to_wire(self) -> dict[str, Any]:
        return {"code": self.code, "message": self.message, **({"file": self.file} if self.file is not None else {})}


@dataclass(frozen=True)
class ManifestFile:
    path: str
    """Relative to the manifest's root, posix separators."""
    role: Role
    sha256: str | None
    """``None``: the file could not be read (a problem says why)."""


@dataclass(frozen=True)
class SourceManifest:
    """The files a notebook's model is declared to be built from."""

    root: Path
    notebook: str
    notebook_id: str | None
    """``None`` when the notebook itself is missing or not a SimpleCAD notebook (see ``problems``)."""
    files: tuple[ManifestFile, ...]
    """Sorted by path; a file listed once with the first role found (a notebook before a module before an input)."""
    notebooks: tuple[str, ...]
    """The notebooks of the ``use`` chain, the notebook itself first."""
    problems: tuple[Problem, ...] = ()

    def paths(self) -> frozenset[str]:
        return frozenset(entry.path for entry in self.files)

    def to_wire(self) -> dict[str, Any]:
        return {
            "notebook": self.notebook,
            "notebook_id": self.notebook_id,
            "files": [{"path": f.path, "role": f.role, "sha256": f.sha256} for f in self.files],
            "notebooks": list(self.notebooks),
            "problems": [problem.to_wire() for problem in self.problems],
        }


def _relative(root: Path, path: Path) -> str | None:
    try:
        return path.resolve().relative_to(root).as_posix()
    except ValueError:
        return None


def _digest(path: Path) -> str | None:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return None


_DYNAMIC_CALLS = {
    ("importlib", "import_module"),
    ("importlib", "__import__"),
    ("util", "spec_from_file_location"),
    ("util", "module_from_spec"),
    ("runpy", "run_path"),
    ("runpy", "run_module"),
    ("imp", "load_source"),
    ("machinery", "SourceFileLoader"),
}


def dynamic_imports(source: str) -> list[str]:
    """The dynamic loads in *source* that a static manifest cannot follow (``importlib.import_module(...)`` ...)."""
    try:
        tree = ast.parse(source)
    except (SyntaxError, ValueError):
        return ["the source cannot be parsed"]
    found: list[str] = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        function = node.func
        if isinstance(function, ast.Name) and function.id in {"__import__", "import_module", "spec_from_file_location", "run_path"}:
            found.append(f"{function.id}(...)")
        elif isinstance(function, ast.Attribute):
            owner = function.value
            owner_name = owner.id if isinstance(owner, ast.Name) else owner.attr if isinstance(owner, ast.Attribute) else ""
            if (owner_name, function.attr) in _DYNAMIC_CALLS:
                found.append(f"{owner_name}.{function.attr}(...)")
    return found


def _entry_config(notebook: Path) -> tuple[NotebookConfig | None, str]:
    """The notebook's config, or ``None`` and why not."""
    if not notebook.is_file():
        return None, "the notebook does not exist (or is not a file)"
    try:
        config = read_notebook_config(notebook)
    except ValueError as error:  # NotebookConfigError: a [tool.simplecadapi] table that does not check out
        return None, f"the notebook's [tool.simplecadapi] table is not valid ({error})"
    if config is None:
        return None, "not a SimpleCAD notebook (its script header has no [tool.simplecadapi] table)"
    return config, ""


def declared_manifest(notebook: str | Path, root: str | Path | None = None) -> SourceManifest:
    """The declared manifest of *notebook*, relative to *root* (default: the notebook's directory).

    Never raises for a notebook that is not fully declarable, the notebook itself included (missing, or without a
    valid ``[tool.simplecadapi]`` table): what is wrong is listed in ``problems``.
    """
    notebook = Path(notebook).resolve()
    root_path = Path(root).resolve() if root is not None else notebook.parent
    problems: list[Problem] = []
    roles: dict[Path, Role] = {}
    chain: list[str] = []
    entry = _relative(root_path, notebook) or notebook.as_posix()
    first, why = _entry_config(notebook)
    if first is None:
        code = "missing" if not notebook.is_file() else "not-a-notebook"
        return SourceManifest(root_path, entry, None, (), (), (Problem(code, why, entry),))

    def add(path: Path, role: Role) -> None:
        resolved = path.resolve()
        if resolved not in roles:
            roles[resolved] = role

    pending = [notebook]
    seen: set[Path] = set()
    while pending:
        current = pending.pop(0).resolve()
        if current in seen:
            continue
        seen.add(current)
        relative = _relative(root_path, current) or current.as_posix()
        config, why = (first, "") if current == notebook else _entry_config(current)
        if config is None:
            code = "missing" if not current.is_file() else "not-a-notebook"
            problems.append(Problem(code, f"a used notebook: {why}", relative))
            continue
        chain.append(relative)
        add(current, "notebook")
        try:
            source = current.read_text(encoding="utf-8")
        except (OSError, UnicodeError) as error:
            problems.append(Problem("unreadable", f"the notebook cannot be read ({error})", relative))
            continue
        modules = local_modules(config, [source])
        for module in sorted(modules.values()):
            add(module, "module")
        for path in sorted(input_files(config)):
            add(path, "input")
        for path in use_calls(source):
            if path is None:
                problems.append(Problem("dynamic-use", "use() is called with a computed path", relative))
            else:
                pending.append(current.parent / path)
        for module in [current, *modules.values()]:
            try:
                text = module.read_text(encoding="utf-8")
            except (OSError, UnicodeError):
                continue  # (reported below as unreadable)
            where = _relative(root_path, module) or module.as_posix()
            for call in dynamic_imports(text):
                problems.append(Problem("dynamic-import", f"{call}: a module loaded at run time is not declared", where))

    files: list[ManifestFile] = []
    for path, role in roles.items():
        relative = _relative(root_path, path)
        if relative is None:
            problems.append(Problem("outside-root", f"{path} is outside {root_path}", path.as_posix()))
            continue
        if not path.is_file():
            problems.append(Problem("missing", "a declared file is missing", relative))
            files.append(ManifestFile(relative, role, None))
            continue
        digest = _digest(path)
        if digest is None:
            problems.append(Problem("unreadable", "a declared file cannot be read", relative))
        files.append(ManifestFile(relative, role, digest))
    files.sort(key=lambda entry: entry.path)
    return SourceManifest(
        root=root_path,
        notebook=entry,
        notebook_id=first.id,
        files=tuple(files),
        notebooks=tuple(chain),
        problems=tuple(problems),
    )


# -- the model a run produced ---------------------------------------------------------------


def _placement_wire(placement: Any) -> dict[str, list[float]]:
    return {key: [float(v) for v in getattr(placement, key)] for key in ("origin", "x_axis", "y_axis", "z_axis")}


def model_digest(product: Any) -> dict[str, Any]:
    """The model as data: every occurrence (component path, definition, placement composed from the root) and the
    geometry fingerprint of every definition's solid.  A part notebook is one occurrence at the identity."""
    from simplecadapi._cpp import Assembly, Part, Solid

    from ..artifacts.geometry_interface import geometry_interface_fingerprint
    from ..product.placement import identity_placement

    occurrences: list[dict[str, Any]] = []
    definitions: dict[str, str] = {}

    def visit(item: Any, path: tuple[str, ...], placement: Any) -> None:
        if isinstance(item, Part):
            body = item.body
            if not isinstance(body, Solid):
                raise TypeError(f"part {item.part_id!r} has no solid body")
            digest = geometry_interface_fingerprint(body, tolerance_profile=_GEOMETRY_PROFILE)
            known = definitions.setdefault(item.part_id, digest)
            if known != digest:
                raise ValueError(f"two parts with id {item.part_id!r} have different solids")
            occurrences.append({"path": list(path), "definition": item.part_id, "placement": _placement_wire(placement)})
            return
        if isinstance(item, Assembly):
            for component in item.components:
                visit(component.item, path + (component.component_id,), placement.compose(component.placement))
            return
        raise ValueError(f"the product is a {type(item).__name__}, not a part or an assembly")

    root = product.part_id if isinstance(product, Part) else getattr(product, "assembly_id", None)
    if root is None:
        raise ValueError(f"the product is a {type(product).__name__}, not a part or an assembly")
    visit(product, (), identity_placement())
    return {"root": root, "occurrences": occurrences, "definitions": dict(sorted(definitions.items()))}


# -- the revision -----------------------------------------------------------------------------


@dataclass(frozen=True)
class ModelRevision:
    """A model's stable revision, or why it has none."""

    status: Literal["verified", "unverifiable"]
    revision: str | None
    manifest: SourceManifest
    problems: tuple[Problem, ...] = ()
    payload: Mapping[str, Any] | None = field(default=None, compare=False)
    """What the revision digests (``None`` when unverifiable)."""

    def to_wire(self) -> dict[str, Any]:
        return {
            "format": REVISION_FORMAT,
            "version": REVISION_VERSION,
            "status": self.status,
            "model_revision": self.revision,
            "problems": [problem.to_wire() for problem in self.problems],
            "manifest": self.manifest.to_wire(),
        }


def _plain(value: Any) -> bool:
    try:
        canonical_bytes(value)
    except Exception:  # noqa: BLE001 (canonical_bytes refuses anything that is not plain JSON data, in several ways)
        return False
    return True


def software_versions() -> dict[str, Any]:
    """The SDK and contract versions a revision is bound to."""
    import marimo

    return {"generator": dict(generator_profile()), "marimo": marimo.__version__, "contract": REVISION_VERSION}


def _plain_value(value: Any) -> Any:
    """A parameter's value as data: a ``scad.var`` is its value (its default), anything else as it is."""
    from simplecadapi._cpp import Var

    return float(value.default) if isinstance(value, Var) else value


def effective_parameters(
    config: NotebookConfig, values: Mapping[str, Any], overrides: Mapping[str, Any] | None
) -> dict[str, Any]:
    """The parameters of the run that built the model, read back from that run.

    ``saved``: the values the editor saved for the notebook (the run applied them, as the editor kernel does);
    ``overrides``: the run's overrides; ``values``: what each parameter, saved name and override held after the run,
    which is what the model was built from.  ``use`` children take no saved values, in the editor either, so only the
    notebook's own are listed.
    """
    from .params import list_parameters, read_saved_params

    saved = read_saved_params(config)
    try:
        declared = {spec.name for spec in list_parameters(config.path)}
    except OSError:
        declared = set()
    names = declared | saved.keys() | set(overrides or {})
    return {
        "saved": dict(sorted(saved.items())),
        "overrides": dict(sorted((overrides or {}).items())),
        "values": {name: _plain_value(values[name]) for name in sorted(names) if name in values},
    }


def model_revision(
    notebook: str | Path,
    *,
    root: str | Path | None = None,
    overrides: Mapping[str, Any] | None = None,
) -> ModelRevision:
    """Check *notebook*'s declared inputs against a run of it and give its stable revision.

    The notebook is run here, once, with the values the editor saved for it and *overrides* applied the way the
    editor kernel applies them, without the cell cache and without projecting a durable definition (the revision is
    of the model the notebook builds, as the editor shows it; an assembly of inline parts has no durable definition
    and still has a model).  The parameters digested are read back from that same run, so the revision and the
    geometry cannot disagree.  A run made elsewhere is never reused: whether it took the same inputs and parameters
    cannot be told from it.  See the module docstring for when a model is unverifiable.
    """
    before = declared_manifest(notebook, root)
    if before.notebook_id is None:  # the notebook itself is missing or not one: nothing to run
        return ModelRevision("unverifiable", None, before, before.problems)
    problems = list(before.problems)
    if overrides and not _plain(dict(overrides)):
        problems.append(Problem("override", "an override is not plain data: it cannot be digested"))
    versions = software_versions()
    if versions["generator"].get("simplecadapi_version") == _UNKNOWN_VERSION:
        problems.append(Problem("sdk-version", "the SimpleCAD SDK's version cannot be told (no package metadata)"))
    from .runner import run_notebook

    try:
        run = run_notebook(Path(notebook), overrides=dict(overrides or {}), cache=False, product=False, saved=True)
    except Exception as error:  # noqa: BLE001 (any failure of the user's notebook makes the model unverifiable)
        problems.append(Problem("run-failed", f"{type(error).__name__}: {error}"))
        run = None
    model: dict[str, Any] | None = None
    parameters: dict[str, Any] | None = None
    if run is not None:
        declared = before.paths()
        for path in sorted(run.dependencies):
            relative = _relative(before.root, Path(path))
            if relative is None or relative not in declared:
                problems.append(
                    Problem("undeclared", "the run depended on a file the manifest does not declare", relative or Path(path).as_posix())
                )
        from .projection import ProductNotFoundError, find_product

        try:
            product = find_product(run.config, run.values, run.reads)
        except ProductNotFoundError as error:
            problems.append(Problem("no-product", f"the run made no product ({error})"))
        else:
            try:
                model = model_digest(product)
            except ValueError as error:
                problems.append(Problem("model", str(error)))
        parameters = effective_parameters(run.config, run.values, overrides)
        if not _plain(parameters["values"]):
            problems.append(Problem("override", "a parameter's value is not plain data: it cannot be digested"))
    after = declared_manifest(notebook, root)
    if after.files != before.files:
        was = {f.path: f for f in before.files}
        now = {f.path: f for f in after.files}
        changed = sorted(path for path in was.keys() | now.keys() if was.get(path) != now.get(path))
        problems.append(Problem("changed", "declared files changed while the model was built: " + ", ".join(changed)))
    if problems:
        return ModelRevision("unverifiable", None, before, tuple(problems))
    payload = {
        "format": REVISION_FORMAT,
        "version": REVISION_VERSION,
        "notebook_id": before.notebook_id,
        "notebook": before.notebook,
        "files": [{"path": f.path, "role": f.role, "sha256": f.sha256} for f in before.files],
        "parameters": parameters,
        "software": versions,
        "model": model,
    }
    revision = "sha256:" + hashlib.sha256(canonical_bytes(payload)).hexdigest()
    return ModelRevision("verified", revision, before, (), payload)


# -- the gate of a formal record import --------------------------------------------------------


@dataclass(frozen=True)
class RecordVerdict:
    """Whether a record saved against a model may be opened on the current one."""

    verdict: Literal["same", "different", "unverifiable", "legacy-signature", "malformed"]
    message: str
    problems: tuple[Problem, ...] = ()

    @property
    def accepted(self) -> bool:
        return self.verdict == "same"


def check_record_revision(record: Mapping[str, Any], current: ModelRevision) -> RecordVerdict:
    """The gate of a formal import: the record's ``modelRevision`` must equal the current model's verified revision.

    A record that only carries the old ``previewSignature`` (the independent compatibility layer) is refused here;
    it is read only by the independent sample entry.
    """
    recorded = record.get("modelRevision")
    if recorded is None:
        if "previewSignature" in record:
            return RecordVerdict("legacy-signature", "the record carries only the old preview signature, not a model revision")
        return RecordVerdict("malformed", "the record has no modelRevision")
    if not isinstance(recorded, str) or not _REVISION.fullmatch(recorded):
        return RecordVerdict("malformed", "the record's modelRevision is not a sha256 revision")
    if current.status != "verified" or current.revision is None:
        return RecordVerdict("unverifiable", "the current model cannot be verified", current.problems)
    if recorded != current.revision:
        return RecordVerdict("different", "the record was saved against another revision of the model")
    return RecordVerdict("same", "the record belongs to this revision of the model")


# -- command line ------------------------------------------------------------------------------


def main(argv: Iterable[str] | None = None) -> int:
    """``python -m simplecadapi.runtime.provenance NOTEBOOK [--root DIR] [--manifest-only]``: print the JSON."""
    parser = argparse.ArgumentParser(prog="python -m simplecadapi.runtime.provenance", description=main.__doc__)
    parser.add_argument("notebook", type=Path)
    parser.add_argument("--root", type=Path, default=None, help="the directory paths are relative to (the workspace)")
    parser.add_argument("--manifest-only", action="store_true", help="list the declared manifest without running")
    args = parser.parse_args(list(argv) if argv is not None else None)
    if args.manifest_only:
        print(json.dumps(declared_manifest(args.notebook, args.root).to_wire(), indent=2))
        return 0
    result = model_revision(args.notebook, root=args.root)
    print(json.dumps(result.to_wire(), indent=2))
    return 0 if result.status == "verified" else 1


if __name__ == "__main__":
    sys.exit(main())
