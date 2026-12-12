"""Both ends of the editor test the same inspection wire examples."""

import json
from pathlib import Path

import pytest

from simplecadapi.editor.inspection_contracts import inspection_reply_matches, is_inspection_payload


_FIXTURES = json.loads((Path(__file__).parent / "fixtures" / "inspection-contracts.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", _FIXTURES["shape"], ids=lambda case: case["name"])
def test_inspection_payload_shape(case):
    assert is_inspection_payload(case["contract"], case["value"]) is case["valid"]


@pytest.mark.parametrize("case", _FIXTURES["association"], ids=lambda case: case["name"])
def test_inspection_reply_association(case):
    request_contract = case["contract"].replace("_reply", "_request")
    assert is_inspection_payload(request_contract, case["issued"])
    assert case["current"] is None or is_inspection_payload(request_contract, case["current"])
    assert is_inspection_payload(case["contract"], case["reply"])
    assert inspection_reply_matches(case["issued"], case["current"], case["reply"]) is case["matches"]


def test_rejects_a_finite_field_overflow_from_json_input():
    request = {**_FIXTURES["shape"][0]["value"], "origin_mm": [float("inf"), 0, 30]}
    assert not is_inspection_payload("section_request", request)
