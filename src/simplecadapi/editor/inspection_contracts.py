"""Shared JSON Schema and request association for formal inspection routes."""

from __future__ import annotations

import json
import math
from functools import lru_cache
from importlib.resources import files
from typing import Literal, Mapping

from jsonschema import Draft202012Validator, validators

InspectionContract = Literal["section_request", "section_reply", "measure_request", "measure_reply"]
_CONTRACTS = frozenset(("section_request", "section_reply", "measure_request", "measure_reply"))
_QUERY_FIELDS = ("server_instance_id", "activation_epoch", "kernel_epoch", "binding_id", "request_id")
_SECTION_FIELDS = ("occurrence_key", "section_session_id", "plane_revision")
_OPERAND_FIELDS = ("occurrence_key", "definition_binding_key", "kind", "topology_token")


def _finite_number(checker, value: object) -> bool:
    if not Draft202012Validator.TYPE_CHECKER.is_type(value, "number"):
        return False
    try:
        return math.isfinite(value)
    except (OverflowError, TypeError, ValueError):
        return False


_WireValidator = validators.extend(
    Draft202012Validator,
    type_checker=Draft202012Validator.TYPE_CHECKER.redefine("number", _finite_number),
)


@lru_cache(maxsize=1)
def _schema() -> dict:
    resource = files("simplecadapi").joinpath("contracts", "inspection-http-1.schema.json")
    schema = json.loads(resource.read_text(encoding="utf-8"))
    Draft202012Validator.check_schema(schema)
    return schema


@lru_cache(maxsize=4)
def _validator(contract: InspectionContract):
    schema = _schema()
    return _WireValidator({"$schema": schema["$schema"], "$defs": schema["$defs"], "$ref": f"#/$defs/{contract}"})


def is_inspection_payload(contract: InspectionContract, value: object) -> bool:
    """Validate decoded JSON before accepting a formal inspection payload."""
    return contract in _CONTRACTS and _validator(contract).is_valid(value)


def _same_fields(fields, issued, echoed, allow_missing: bool = False) -> bool:
    return all((allow_missing and field not in echoed) or issued[field] == echoed.get(field) for field in fields)


def _same_operands(issued, echoed) -> bool:
    return len(issued) == len(echoed) and all(_same_fields(_OPERAND_FIELDS, left, right) for left, right in zip(issued, echoed))


def inspection_reply_matches(
    issued: Mapping,
    current: Mapping | None,
    reply: Mapping,
) -> bool:
    """Match validated data. A retired call has no current identity, even for a partial error."""
    partial_error = not reply["ok"] and "section_status" not in reply
    if current is None or not _same_fields(_QUERY_FIELDS, issued, current) or not _same_fields(_QUERY_FIELDS, issued, reply, partial_error):
        return False

    if "section_session_id" in issued:
        return (
            "section_session_id" in current
            and "entities" not in reply
            and _same_fields(_SECTION_FIELDS, issued, current)
            and _same_fields(_SECTION_FIELDS, issued, reply, partial_error)
        )

    return (
        "entities" in current
        and "section_session_id" not in reply
        and "section_status" not in reply
        and _same_operands(issued["entities"], current["entities"])
        and (_same_operands(issued["entities"], reply["entities"]) if "entities" in reply else partial_error)
    )
