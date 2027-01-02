"""Formal sections of a single instance, in its own CAD millimetres.

Validate the wire request before it can replace pending work. The kernel
resolves the instance and intersects it in the same queued operation.
Display and assembly transforms belong to the viewer, not to this query.
"""

from __future__ import annotations

import math
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING

from simplecadapi.runtime import live
from simplecadapi.scene.preview import BindingError

from .inspection_contracts import inspection_reply_matches, is_inspection_payload
from .section import SectionInputError, compute_section_contours, format_section_reply

if TYPE_CHECKING:
    from .server import QueryOutcome

_SESSION = ("server_instance_id", "activation_epoch", "kernel_epoch")
_IDENTIFIERS = ("server_instance_id", "binding_id", "occurrence_key", "section_session_id")
_COUNTERS = ("activation_epoch", "kernel_epoch", "request_id", "plane_revision")
_ERROR_STATUS = {
    "invalid_request": 400,
    "invalid_plane": 400,
    "invalid_selection": 400,
    "not_ready": 409,
    "stale_model": 409,
    "superseded": 409,
    "target_missing": 422,
    "target_ambiguous": 422,
    "binding_mismatch": 422,
    "internal_error": 500,
    "transport_error": 502,
}


def _identity(body: dict) -> dict:
    """Only echo well-formed identifiers and exact integer counters, even on a bad request."""
    identity = {}
    for field in _IDENTIFIERS:
        value = body.get(field)
        if isinstance(value, str) and value:
            try:
                value.encode("utf-8")
            except UnicodeEncodeError:
                continue  # A lone surrogate cannot be echoed in the UTF-8 HTTP response.
            identity[field] = value
    for field in _COUNTERS:
        value = body.get(field)
        if type(value) is int and 0 <= value <= 2**53 - 1:
            identity[field] = value
    return identity


def _error(identity: dict, code: str, message: str) -> dict:
    return {**identity, "ok": False, "error_code": code, "message": message}


def _request_error(body: dict, identity: dict) -> dict | None:
    missing = [key for key in (*_IDENTIFIERS, *_COUNTERS) if key not in identity]
    missing += [key for key in ("origin_mm", "normal") if key not in body]
    if missing:
        return _error(identity, "invalid_request", "Missing or invalid section fields: " + ", ".join(missing))
    if "samples_per_edge" in body and type(body["samples_per_edge"]) is not int:
        return _error(identity, "invalid_request", "samples_per_edge must be an integer")
    if not is_inspection_payload("section_request", body):
        if is_inspection_payload("section_request", {**body, "origin_mm": [0, 0, 0], "normal": [0, 0, 1]}):
            return _error(identity, "invalid_plane", "Expected two finite 3-vectors and a nonzero normal")
        return _error(identity, "invalid_request", "Invalid section parameters or unexpected fields")
    # Apply the solver's degeneracy threshold before admitting a replacement to the queue.
    squared = sum(float(v) * float(v) for v in body["normal"])
    if not math.isfinite(squared) or math.sqrt(squared) <= 1e-12:
        return _error(identity, "invalid_plane", "Cannot normalize the section plane normal")
    return None


def section_preview(request: dict, *, native_binding=None) -> dict:
    """Kernel side. Always resolve the requested occurrence, even for a shared mesh."""
    identity = _identity(request)
    if error := _request_error(request, identity):
        return error
    try:
        binding = live.bound_scene(request["binding_id"]) if native_binding is None else native_binding
        if binding.binding_id != request["binding_id"] or any(
            binding.identity.get(field) != request[field] for field in _SESSION
        ):
            return _error(identity, "stale_model", "The binding belongs to another editor session")
        if not binding.ready:
            return _error(identity, "not_ready", "The native scene binding is incomplete")
        target = binding.occurrence(request["occurrence_key"])
        if target.occurrence_key != request["occurrence_key"]:
            return _error(identity, "binding_mismatch", "The resolved instance does not match the requested target")
        result = compute_section_contours(
            target.shape,
            request["origin_mm"],
            request["normal"],
            samples_per_edge=request.get("samples_per_edge"),
            max_chord_error_mm=request.get("max_chord_error_mm"),
        )
        return format_section_reply(result, identity)
    except BindingError as exc:
        return _error(identity, exc.code, exc.message)
    except SectionInputError as exc:
        return _error(identity, exc.error_code, exc.message)
    except Exception as exc:  # noqa: BLE001 - distinguish an internal failure from a broken transport
        return _error(identity, "internal_error", f"Section query failed ({type(exc).__name__})")


async def query_section(
    body: object,
    serve: Callable[[dict], Awaitable[QueryOutcome]],
) -> tuple[int, dict | None]:
    """Keep classified geometry failures distinct from binding and transport errors."""
    if not isinstance(body, dict):
        return 400, _error({}, "invalid_request", "Expected a section request object")
    identity = _identity(body)
    if error := _request_error(body, identity):
        return 400, error
    try:
        outcome = await serve(body)
    except OSError:
        return 502, _error(identity, "transport_error", "Failed to open the kernel section transport")
    if outcome.gone:
        return 499, None
    if outcome.error_code is not None:
        return outcome.status, outcome.error(**identity)

    # MarimoKernel.section_query validates the full schema on the queue worker.
    # JSON Schema accepts 0.0 as an integer, but raw counts must be exact integers.
    reply = outcome.answer
    if (
        _identity(reply) != identity
        or not inspection_reply_matches(body, body, reply)
        or any(type(reply[key]) is not int for key in ("raw_edge_count", "raw_vertex_count") if reply.get(key) is not None)
    ):
        return 502, _error(identity, "transport_error", "The kernel returned an invalid or unrelated section reply")
    if reply["ok"]:
        return 200, reply
    if "section_status" in reply:
        return (500 if reply["section_status"] == "solve_failed" else 422), reply
    return _ERROR_STATUS[reply["error_code"]], reply
