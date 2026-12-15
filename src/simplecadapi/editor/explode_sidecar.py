"""The explode plan next to a notebook: read it safely, and check it against the model the server holds.

The plan of ``<dir>/<stem>.py`` is ``<dir>/<stem>.explode.json`` (design: docs/designs/zxr.md, section 3.3).  The page
never names the file: the server derives it from the open notebook and reads it from inside the workspace only.  Every
directory from the workspace down and the file itself are opened without following links, the opened file must be a
regular file, and at most :data:`~.explode_steps.MAX_DOCUMENT_BYTES` + 1 bytes are read, so an oversized file is refused
without reading it whole.

The plan is checked against the assembly the server last accepted from the kernel.  The server does not hold the SDK
product, only its preview, so the occurrence tree comes from the preview's nodes (``node/<root>/<component path>``,
:func:`simplecadapi.scene.preview.compile_preview`) and the bounding box from the parts' positions and the nodes'
placements.  Both are what the viewer draws, so the plan is checked against the model it is shown on.
"""

from __future__ import annotations

import errno
import math
import os
import stat
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any, Literal

import numpy as np

from .explode_steps import (
    MAX_DOCUMENT_BYTES,
    AssemblyTree,
    ExplodePlanError,
    ResolvedPlan,
    load_plan,
)

SUFFIX = ".explode.json"
_SURFACE_PREFIX = "node/surface/"  # (simplecadapi.scene.preview.SURFACE_NODE_PREFIX)

Bounds = tuple[tuple[float, float, float], tuple[float, float, float]]


@dataclass(frozen=True)
class SidecarRead:
    """What reading the plan file gave: ``absent`` (no file), ``ok`` (its bytes) or ``refused`` (and why)."""

    status: Literal["absent", "ok", "refused"]
    data: bytes | None = None
    reason: str | None = None


def sidecar_name(notebook: str) -> str:
    """The plan file of the notebook at workspace-relative *notebook* (``a/b.py`` -> ``a/b.explode.json``)."""
    path = PurePosixPath(notebook)
    return (path.parent / f"{path.stem}{SUFFIX}").as_posix()


def _relative_parts(relative: str) -> list[str] | None:
    path = PurePosixPath(relative)
    if path.is_absolute() or not path.parts:
        return None
    parts = list(path.parts)
    if any(part in ("", ".", "..") or "\\" in part or "\0" in part for part in parts):
        return None
    return parts


def _refused(reason: str) -> SidecarRead:
    return SidecarRead("refused", reason=reason)


def _read_open_file(fd: int) -> SidecarRead:
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode):
        return _refused("the plan is not a regular file")
    chunks: list[bytes] = []
    size = 0
    while size <= MAX_DOCUMENT_BYTES:
        chunk = os.read(fd, MAX_DOCUMENT_BYTES + 1 - size)
        if not chunk:
            break
        chunks.append(chunk)
        size += len(chunk)
    if size > MAX_DOCUMENT_BYTES:
        return _refused(f"the plan is larger than {MAX_DOCUMENT_BYTES} bytes")
    return SidecarRead("ok", data=b"".join(chunks))


_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
_DIRECTORY = getattr(os, "O_DIRECTORY", 0)
_NONBLOCK = getattr(os, "O_NONBLOCK", 0)  # a FIFO must not block the open; it is refused right after
_BINARY = getattr(os, "O_BINARY", 0)
_LINK_ERRORS = {errno.ELOOP, errno.EMLINK} | ({errno.EFTYPE} if hasattr(errno, "EFTYPE") else set())


def _walk_at(root: Path, parts: list[str]) -> SidecarRead:
    """Open each directory relative to the one before it (``dir_fd``) without following a link: no path is resolved
    twice, so a directory swapped for a link while the plan is read cannot lead outside the workspace."""
    fds: list[int] = []
    try:
        try:
            fds.append(os.open(root, os.O_RDONLY | _DIRECTORY))
        except FileNotFoundError:
            return SidecarRead("absent")
        for name in parts[:-1]:
            try:
                fds.append(os.open(name, os.O_RDONLY | _DIRECTORY | _NOFOLLOW, dir_fd=fds[-1]))
            except FileNotFoundError:
                return SidecarRead("absent")
            except NotADirectoryError:
                # (Linux answers a link opened with O_DIRECTORY | O_NOFOLLOW with ENOTDIR, not ELOOP)
                try:
                    linked = stat.S_ISLNK(os.stat(name, dir_fd=fds[-1], follow_symlinks=False).st_mode)
                except OSError:
                    linked = False
                return _refused(f"{name} is a link" if linked else f"{name} is not a directory")
            except OSError as error:
                if error.errno in _LINK_ERRORS:
                    return _refused(f"{name} is a link")
                raise
        try:
            fd = os.open(parts[-1], os.O_RDONLY | _NOFOLLOW | _NONBLOCK, dir_fd=fds[-1])
        except FileNotFoundError:
            return SidecarRead("absent")
        except OSError as error:
            if error.errno in _LINK_ERRORS:
                return _refused("the plan is a link")
            raise
        fds.append(fd)
        return _read_open_file(fd)
    finally:
        for fd in reversed(fds):
            os.close(fd)


def _is_link(info: os.stat_result) -> bool:
    reparse = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, "st_file_attributes", 0) & reparse)


def _walk_checked(root: Path, parts: list[str]) -> SidecarRead:
    """Where ``dir_fd`` is not supported (Windows): no component may be a link or a reparse point, and the file opened
    must be the file that was checked (same device and inode)."""
    current = root
    for index, name in enumerate(parts):
        current = current / name
        try:
            info = os.lstat(current)
        except FileNotFoundError:
            return SidecarRead("absent")
        if _is_link(info):
            return _refused("the plan is a link" if index == len(parts) - 1 else f"{name} is a link")
        if index < len(parts) - 1 and not stat.S_ISDIR(info.st_mode):
            return _refused(f"{name} is not a directory")
    if not stat.S_ISREG(info.st_mode):
        return _refused("the plan is not a regular file")
    try:
        fd = os.open(current, os.O_RDONLY | _BINARY | _NOFOLLOW)
    except FileNotFoundError:
        return SidecarRead("absent")
    try:
        opened = os.fstat(fd)
        if (opened.st_dev, opened.st_ino) != (info.st_dev, info.st_ino):
            return _refused("the plan was replaced while it was read")
        return _read_open_file(fd)
    finally:
        os.close(fd)


def read_sidecar(workspace: Path, relative: str) -> SidecarRead:
    """Read the workspace file *relative* (a posix path) as a plan, refusing links, escapes and special files.

    Never raises for a file that is not there or not acceptable; an unexpected OS error is reported as ``refused``.
    """
    parts = _relative_parts(relative)
    if parts is None:
        return _refused(f"{relative!r} is not a path inside the workspace")
    try:
        if os.open in os.supports_dir_fd and _NOFOLLOW and _DIRECTORY:
            return _walk_at(workspace, parts)
        return _walk_checked(workspace, parts)
    except OSError as error:
        return _refused(f"the plan could not be read ({error.strerror or error})")


# -- the assembly the preview shows ----------------------------------------------------------


class NotAnAssembly(ValueError):
    """The preview is not of one assembly (a single part, open solids or surfaces only)."""


def _corner_points(bounds: Bounds) -> np.ndarray:
    (x0, y0, z0), (x1, y1, z1) = bounds
    return np.array([[x, y, z] for x in (x0, x1) for y in (y0, y1) for z in (z0, z1)], dtype=float)


def part_bounds_gltf(meta: Mapping[str, Any], data: bytes) -> Bounds | None:
    """The bounding box of one stored part's positions, glTF metres (``None`` for a part with no vertex)."""
    ref = meta["positions"]
    count = int(ref["count"])
    if count < 3:
        return None
    positions = np.frombuffer(data, dtype="<f4", count=count, offset=int(ref["offset"])).reshape(-1, 3)
    low, high = positions.min(axis=0), positions.max(axis=0)
    return (tuple(float(v) for v in low), tuple(float(v) for v in high))  # type: ignore[return-value]


def _placed_box_mm(transform: Mapping[str, Any], bounds: Bounds) -> np.ndarray:
    """The 8 corners of a part's box (glTF metres, part local) placed in assembly CAD millimetres."""
    gltf = _corner_points(bounds)
    cad = np.stack([gltf[:, 0], -gltf[:, 2], gltf[:, 1]], axis=1) * 1000.0  # inverse of (x, y, z) -> (x, z, -y) / 1000
    axes = np.array([transform["x_axis"], transform["y_axis"], transform["z_axis"]], dtype=float)
    return np.asarray(transform["origin"], dtype=float) + cad @ axes


def assembly_tree_from_preview(
    nodes: Iterable[Mapping[str, Any]], bounds_of: Callable[[str], Bounds | None]
) -> AssemblyTree:
    """The occurrence tree of the assembly a preview draws, and the diagonal of its assembled box.

    Only placed parts count (``node/<root>/<path>``); surfaces and open solids of the notebook are not occurrences.
    The diagonal is that of the box around every placed part's box (at least as large as the exact one, so the
    offset bound it sets is never tighter than the design's).  Raises :class:`NotAnAssembly` when the preview is not
    of one assembly, ``ValueError`` when its node ids do not form a tree (a component id with a ``/`` in it).
    """
    root: str | None = None
    leaves: list[tuple[str, ...]] = []
    low = np.full(3, math.inf)
    high = np.full(3, -math.inf)
    for node in nodes:
        node_id = str(node["node_id"])
        if node_id.startswith(_SURFACE_PREFIX) or not node_id.startswith("node/"):
            continue
        segments = node_id[len("node/"):].split("/")
        if segments[-1].startswith("body:"):
            continue  # an open solid of the notebook
        if len(segments) < 2:
            raise NotAnAssembly("the notebook shows a single part, not an assembly")
        if root is None:
            root = segments[0]
        elif segments[0] != root:
            raise NotAnAssembly("the preview shows more than one root")
        leaves.append(tuple(segments[1:]))
        bounds = bounds_of(str(node["part"]))
        if bounds is not None:
            corners = _placed_box_mm(node["transform"], bounds)
            low = np.minimum(low, corners.min(axis=0))
            high = np.maximum(high, corners.max(axis=0))
    if root is None:
        raise NotAnAssembly("the notebook shows no assembly")
    diagonal = float(np.linalg.norm(high - low)) if np.all(np.isfinite(low)) else 0.0
    return AssemblyTree(root, tuple(leaves), diagonal)


# -- the plan of the model ----------------------------------------------------------------


@dataclass(frozen=True)
class PlanOutcome:
    """The plan state to publish: ``absent``, ``ready`` (with the resolved plan) or ``invalid`` (with the error)."""

    status: Literal["absent", "ready", "invalid"]
    plan: ResolvedPlan | None = None
    error: Mapping[str, Any] | None = None

    @property
    def revision(self) -> str | None:
        return self.plan.plan_revision if self.plan is not None else None

    def error_wire(self) -> dict[str, Any] | None:
        return dict(self.error) if self.error is not None else None


def _error(code: str, message: str, **where: Any) -> PlanOutcome:
    return PlanOutcome("invalid", error={"code": code, "message": message, **{k: v for k, v in where.items() if v is not None}})


def plan_for_model(
    workspace: Path,
    notebook: str,
    nodes: Iterable[Mapping[str, Any]],
    bounds_of: Callable[[str], Bounds | None],
) -> PlanOutcome:
    """Read the plan of *notebook* and check it against the model drawn by *nodes*: all of it or nothing."""
    read = read_sidecar(workspace, sidecar_name(notebook))
    if read.status == "absent":
        return PlanOutcome("absent")
    if read.status == "refused" or read.data is None:
        return _error("unreadable", read.reason or "the plan could not be read")
    try:
        tree = assembly_tree_from_preview(nodes, bounds_of)
    except NotAnAssembly as error:
        return _error("not-assembly", str(error))
    except ValueError as error:
        return _error("ambiguous-tree", f"the model's occurrence paths are not a tree ({error})")
    try:
        return PlanOutcome("ready", plan=load_plan(read.data, tree))
    except ExplodePlanError as error:
        return _error(
            error.code,
            str(error),
            step_index=error.step_index,
            step_id=error.step_id,
            path=list(error.path) if error.path is not None else None,
        )
