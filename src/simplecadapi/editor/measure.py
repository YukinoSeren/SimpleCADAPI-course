"""M-02 measurement queries over the editor's confirmed native scene.

The editor validates the HTTP body before dispatch. Only the kernel resolves
topology and measures it. The caller supplies the shared queue, which checks
the live publication before enqueueing, before sending and before replying.
A native binding can outlive its publication and is never proof of readiness.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Any

from simplecadapi.runtime import live
from simplecadapi.scene.measure import Measurement, measure_entities
from simplecadapi.scene.preview import BindingError

from .inspection_contracts import inspection_reply_matches, is_inspection_payload

_SESSION = ("server_instance_id", "activation_epoch", "kernel_epoch")
_COUNTERS = ("activation_epoch", "kernel_epoch", "request_id")
_FIELDS = (*_SESSION, "binding_id", "request_id", "entities")
_STATUS = {
    "invalid_request": 400,
    "invalid_selection": 400,
    "not_ready": 409,
    "stale_model": 409,
    "target_missing": 422,
    "target_ambiguous": 422,
    "internal_error": 500,
}


def _error(request: dict, code: str, message: str) -> dict:
    return {**request, "ok": False, "error_code": code, "message": message}


def _invalid_request(body: object) -> dict | None:
    """On a malformed request echo only independently valid correlation fields.

    The schema permits mathematical integers such as 1.0. Match the editor's
    strict counter checks so no float or boolean can stand in for an epoch.
    """
    if not isinstance(body, dict):
        return _error({}, "invalid_request", "Expected a measurement request object")
    if all(type(body.get(name)) is int for name in _COUNTERS) and is_inspection_payload("measure_request", body):
        return None

    error = _error({}, "invalid_request", "Unexpected fields in measurement request")
    for name in _FIELDS:
        if name not in body or (name in _COUNTERS and type(body[name]) is not int):
            continue
        # Reuse the contract for bounds, token fields and the entire ordered list.
        if is_inspection_payload("measure_reply", {**error, name: body[name]}):
            error[name] = body[name]
    invalid = [name for name in _FIELDS if name not in error]
    if invalid:
        error["message"] = "Missing or invalid measurement fields: " + ", ".join(invalid)
    return error


def _reading(item: Measurement) -> dict:
    if item.status == "solve_failed":
        return {
            "id": item.id,
            "status": "solve_failed",
            "message": item.reason or "The measurement solver returned no result",
            "retryable": True,
        }
    return {
        "id": item.id,
        "status": "ready",
        "value": item.value,
        "unit": item.unit,
        "anchors": [
            {"occurrence_key": anchor.occurrence_key, "assembled_cad_point_mm": list(anchor.point_mm)}
            for anchor in item.anchors
        ],
    }


def measure_preview(request: dict, *, native_binding=None) -> dict:
    """Kernel side of a queued measurement. Resolve both operands on one immutable binding."""
    if error := _invalid_request(request):
        return error
    try:
        binding = live.bound_scene(request["binding_id"]) if native_binding is None else native_binding
        if binding.binding_id != request["binding_id"] or any(binding.identity.get(field) != request[field] for field in _SESSION):
            return _error(request, "stale_model", "The binding belongs to another editor session")
        if not binding.ready:
            return _error(request, "not_ready", "The native scene binding is incomplete")

        entities = []
        for operand in request["entities"]:
            bound = binding.entity(
                operand["occurrence_key"],
                operand["definition_binding_key"],
                operand["kind"],
                operand["topology_token"],
            )
            if bound.occurrence.kind == "loose-surface":
                return _error(request, "invalid_selection", "Select an entity on a solid")
            entities.append(bound.measurement_entity())
        results = measure_entities(entities)
    except BindingError as exc:
        # A valid instance with another definition's token is a selection
        # error for measurement. Keep the resolver's diagnostic for the user.
        if exc.code == "binding_mismatch":
            return _error(request, "invalid_selection", f"{exc.code}: {exc.message}")
        return _error(request, exc.code, exc.message)
    except ValueError as exc:
        return _error(request, "invalid_selection", str(exc) or "Invalid measurement selection")
    except Exception as exc:  # noqa: BLE001 - keep kernel failures separate from transport failures
        return _error(request, "internal_error", f"Measurement failed ({type(exc).__name__})")

    if not results:
        return _error(request, "invalid_selection", "Select a measurable edge or two distinct entities")
    reply = {**request, "ok": True, "measurements": [_reading(item) for item in results]}
    if not is_inspection_payload("measure_reply", reply):
        return _error(request, "internal_error", "The solver returned an invalid measurement")
    return reply


async def query_measurements(
    body: object,
    serve: Callable[[dict], Awaitable[Any]],
) -> tuple[int, dict | None]:
    """Validate a decoded body, await the shared queue's QueryOutcome and check the reply.

    The supplied serve function takes the complete identity (including ordered
    entities) and submits one measurement. A disconnected caller gets no body.
    """
    if error := _invalid_request(body):
        return 400, error
    assert isinstance(body, dict)
    request = {**body, "entities": [dict(entity) for entity in body["entities"]]}
    outcome = await serve(request)
    if outcome.gone:
        return 499, None
    if outcome.error_code is not None:
        return outcome.status, _error(request, outcome.error_code, outcome.message or outcome.error_code)

    answer = outcome.answer
    if not is_inspection_payload("measure_reply", answer) or not inspection_reply_matches(request, request, answer):
        return 502, _error(request, "transport_error", "The kernel returned an invalid or unrelated measurement reply")
    if not answer["ok"]:
        return _STATUS.get(answer["error_code"], 500), {**answer, **request}
    selected = {entity["occurrence_key"] for entity in request["entities"]}
    for item in answer["measurements"]:
        if item["status"] == "ready" and any(a["occurrence_key"] not in selected for a in item["anchors"]):
            return 502, _error(request, "transport_error", "Measurement anchors do not match the selected instances")
    return 200, answer
