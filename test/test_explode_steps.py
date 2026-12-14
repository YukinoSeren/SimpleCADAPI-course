"""E-01: explode plans are validated strictly and expanded into absolute per-step leaf offsets."""

from __future__ import annotations

import json
import math
from pathlib import Path

import pytest

from simplecadapi.editor.explode_steps import (
    MAX_AFFECTED_LEAVES,
    MAX_DOCUMENT_BYTES,
    MAX_MOVES_PER_STEP,
    MAX_STEPS,
    AssemblyTree,
    ExplodePlanError,
    assembly_tree_from_product,
    decode_plan_document,
    load_plan,
    parse_plan,
    resolve_plan,
)

PARITY = json.loads((Path(__file__).parent / "fixtures" / "explode_steps" / "parity.json").read_text(encoding="utf-8"))


def plan_doc(*steps, assembly_id="rig"):
    return {"format": "simplecadapi.explode", "version": 1, "assemblyId": assembly_id, "steps": list(steps)}


def step(step_id, *moves, label=None):
    return {"id": step_id, "label": label or step_id, "moves": [{"path": list(p), "translationMm": list(v)} for p, v in moves]}


RIG = AssemblyTree("rig", (("base",), ("arm", "link"), ("arm", "tip"), ("cover",)), 40.0)


def expect_error(code, call, *args, **kwargs):
    with pytest.raises(ExplodePlanError) as caught:
        call(*args, **kwargs)
    assert caught.value.code == code, str(caught.value)
    return caught.value


# -- parity with the viewer --------------------------------------------------------------------------------------


def wire_from_case(case):
    """The wire form the case expects, built from its plan and its hand-worked offsets."""
    return {
        "format": "simplecadapi.explode.resolved",
        "version": 1,
        "assemblyId": case["plan"]["assemblyId"],
        "planRevision": case["expectedPlanRevision"],
        "leaves": case["expectedLeaves"],
        "steps": [
            {
                "id": s["id"],
                "label": s["label"],
                **({"description": s["description"]} if "description" in s else {}),
                "offsetsMm": [[float(c) for c in v] for v in offsets],
            }
            for s, offsets in zip(case["plan"]["steps"], case["expectedOffsetsMm"])
        ],
    }


@pytest.mark.parametrize("case", PARITY["cases"], ids=[c["name"] for c in PARITY["cases"]])
def test_parity_cases_expand_to_the_hand_worked_offsets(case):
    tree = AssemblyTree(case["tree"]["rootId"], tuple(map(tuple, case["tree"]["leaves"])), case["tree"]["diagonalMm"])
    resolved = load_plan(json.dumps(case["plan"]).encode(), tree)
    assert resolved.to_wire() == wire_from_case(case)
    assert all(v == (0.0, 0.0, 0.0) for v in resolved.offsets_at(0).values())
    with pytest.raises(IndexError):
        resolved.offsets_at(len(case["plan"]["steps"]) + 1)


# -- step semantics ------------------------------------------------------------------------------------------


def test_returning_to_an_earlier_target_gives_the_same_bits():
    awkward = (0.1, 0.2, 0.30000000000000004)
    resolved = resolve_plan(
        parse_plan(plan_doc(
            step("a", (["arm"], awkward)),
            step("b", (["arm"], (7.7, -3.3, 1.1)), (["arm", "tip"], (0.7, 0.1, 0.0))),
            step("c", (["arm"], awkward), (["arm", "tip"], (0, 0, 0))),
        )),
        RIG,
    )
    assert resolved.offsets_at(3) == resolved.offsets_at(1)


def test_unmoved_leaves_are_not_listed_and_negative_zero_is_normalised():
    resolved = resolve_plan(parse_plan(plan_doc(step("a", (["cover"], (-0.0, 4, 0))))), RIG)
    assert resolved.leaves == (("cover",),)
    offset = resolved.offsets_at(1)[("cover",)]
    assert offset == (0.0, 4.0, 0.0) and math.copysign(1.0, offset[0]) == 1.0


def test_plan_revision_ignores_spelling_but_not_content():
    a = parse_plan(plan_doc(step("a", (["arm"], (20, 0, 0)))))
    b = parse_plan(json.loads('{"steps":[{"moves":[{"translationMm":[20.0,0.0,0.0],"path":["arm"]}],"label":"a","id":"a"}],'
                              '"assemblyId":"rig","version":1,"format":"simplecadapi.explode"}'))
    c = parse_plan(plan_doc(step("a", (["arm"], (20, 0, 0)), label="other")))
    assert a.revision == b.revision != c.revision
    assert a.revision.startswith("sha256:") and len(a.revision) == 7 + 64


# -- decoding ------------------------------------------------------------------------------------------------


GOOD = json.dumps(plan_doc(step("a", (["arm"], (1, 0, 0))))).encode()


def test_document_size_limit_is_inclusive():
    padded = GOOD + b" " * (MAX_DOCUMENT_BYTES - len(GOOD))
    assert len(padded) == MAX_DOCUMENT_BYTES
    load_plan(padded, RIG)
    expect_error("too-large", decode_plan_document, padded + b" ")


@pytest.mark.parametrize(
    ("data", "code"),
    [
        (b"\xff" + GOOD, "not-utf8"),
        (b"\xef\xbb\xbf" + GOOD, "not-utf8"),
        (b'{"format": "a", "format": "b"}', "duplicate-key"),
        (GOOD.replace(b'"moves": [{', b'"moves": [{"path": ["x"], '), "duplicate-key"),
        (GOOD.replace(b"[1, 0, 0]", b"[NaN, 0, 0]"), "non-finite"),
        (GOOD.replace(b"[1, 0, 0]", b"[Infinity, 0, 0]"), "non-finite"),
        (GOOD.replace(b"[1, 0, 0]", b"[-Infinity, 0, 0]"), "non-finite"),
        (GOOD.replace(b"[1, 0, 0]", b"[1e999, 0, 0]"), "non-finite"),
        (GOOD.replace(b"[1, 0, 0]", b"[1" + b"0" * 400 + b", 0, 0]"), "offset-too-large"),
        (GOOD[:-1], "not-json"),
    ],
    ids=["bad-byte", "bom", "dup-top", "dup-nested", "nan", "inf", "-inf", "overflow-float", "overflow-int", "truncated"],
)
def test_undecodable_documents_are_rejected(data, code):
    expect_error(code, load_plan, data, RIG)


def test_lone_surrogate_escapes_are_rejected_not_crashed_on():
    expect_error("bad-text", load_plan, GOOD.replace(b'"label": "a"', b'"label": "\\ud800"'), RIG)


def test_labels_count_characters_not_bytes():
    parse_plan(mutate(lambda d: d["steps"][0].update(label="\U0001F527" * 200)))
    expect_error("too-long", parse_plan, mutate(lambda d: d["steps"][0].update(label="\U0001F527" * 201)))


def test_decode_wants_bytes():
    with pytest.raises(TypeError):
        decode_plan_document(GOOD.decode())


# -- structure -----------------------------------------------------------------------------------------------


def mutate(edit):
    document = plan_doc(step("a", (["arm"], (1, 0, 0))))
    edit(document)
    return document


@pytest.mark.parametrize(
    ("edit", "code"),
    [
        (lambda d: d.update(extra=1), "unknown-field"),
        (lambda d: d.pop("steps"), "missing-field"),
        (lambda d: d.update(format="other"), "bad-format"),
        (lambda d: d.update(version=2), "bad-version"),
        (lambda d: d.update(version=True), "bad-version"),
        (lambda d: d.update(version=1.0), "bad-version"),
        (lambda d: d.update(assemblyId=""), "bad-type"),
        (lambda d: d.update(assemblyId="x" * 129), "too-long"),
        (lambda d: d.update(steps=[]), "bad-type"),
        (lambda d: d.update(steps={}), "bad-type"),
        (lambda d: d["steps"].append("step"), "bad-type"),
        (lambda d: d["steps"][0].update(color="red"), "unknown-field"),
        (lambda d: d["steps"][0].pop("label"), "missing-field"),
        (lambda d: d["steps"][0].update(label="   "), "bad-type"),
        (lambda d: d["steps"][0].update(label="x" * 201), "too-long"),
        (lambda d: d["steps"][0].update(description=3), "bad-type"),
        (lambda d: d["steps"][0].update(description="x" * 2001), "too-long"),
        (lambda d: d["steps"][0].update(id=7), "bad-type"),
        (lambda d: d["steps"][0].update(moves=[]), "bad-type"),
        (lambda d: d["steps"][0]["moves"].append(7), "bad-type"),
        (lambda d: d["steps"][0]["moves"][0].update(rotation=[0, 0, 0]), "unknown-field"),
        (lambda d: d["steps"][0]["moves"][0].pop("path"), "missing-field"),
        (lambda d: d["steps"][0]["moves"][0].update(path=[]), "bad-path"),
        (lambda d: d["steps"][0]["moves"][0].update(path="arm"), "bad-path"),
        (lambda d: d["steps"][0]["moves"][0].update(path=["arm", ""]), "bad-path"),
        (lambda d: d["steps"][0]["moves"][0].update(path=["arm", 3]), "bad-path"),
        (lambda d: d["steps"][0]["moves"][0].update(path=["s"] * 17), "bad-path"),
        (lambda d: d["steps"][0]["moves"][0].update(path=["壳" * 43]), "bad-path"),  # 129 UTF-8 bytes
        (lambda d: d["steps"][0]["moves"][0].update(translationMm=[1, 0]), "bad-vector"),
        (lambda d: d["steps"][0]["moves"][0].update(translationMm=[True, 0, 0]), "bad-vector"),
        (lambda d: d["steps"][0]["moves"][0].update(translationMm=["1", 0, 0]), "bad-vector"),
        (lambda d: d["steps"][0]["moves"][0].update(translationMm=None), "bad-vector"),
        (lambda d: d.update(assemblyId="\ud800"), "bad-text"),
        (lambda d: d["steps"][0].update(id="a\udfff"), "bad-text"),
        (lambda d: d["steps"][0].update(label="\ud800"), "bad-text"),
        (lambda d: d["steps"][0].update(description="\ud800"), "bad-text"),
        (lambda d: d["steps"][0]["moves"][0].update(path=["\ud800"]), "bad-text"),
    ],
)
def test_structural_errors_are_rejected(edit, code):
    expect_error(code, parse_plan, mutate(edit))


def test_structure_bounds_are_inclusive():
    parse_plan(plan_doc(*[step(f"s{i}", (["arm"], (i, 0, 0))) for i in range(MAX_STEPS)]))
    expect_error("too-many-steps", parse_plan, plan_doc(*[step(f"s{i}", (["arm"], (i, 0, 0))) for i in range(MAX_STEPS + 1)]))
    parse_plan(plan_doc(step("a", *[([f"c{i}"], (1, 0, 0)) for i in range(MAX_MOVES_PER_STEP)])))
    expect_error("too-many-moves", parse_plan, plan_doc(step("a", *[([f"c{i}"], (1, 0, 0)) for i in range(MAX_MOVES_PER_STEP + 1)])))
    parse_plan(plan_doc(step("a", (["s"] * 16, (1, 0, 0)))))
    parse_plan(plan_doc(step("a", (["壳" * 42 + "ab"], (1, 0, 0)))))  # 128 bytes


def test_errors_name_their_step_and_path():
    error = expect_error(
        "duplicate-target", parse_plan,
        plan_doc(step("a", (["arm"], (1, 0, 0))), step("b", (["cover"], (1, 0, 0)), (["cover"], (2, 0, 0)))),
    )
    assert (error.step_index, error.step_id, error.path) == (1, "b", ("cover",))
    assert str(error).startswith("step 2 ('b'), path cover:")
    error = expect_error("duplicate-step", parse_plan, plan_doc(step("a", (["arm"], (1, 0, 0))), step("a", (["cover"], (1, 0, 0)))))
    assert error.step_index == 1


# -- checks against the assembly -----------------------------------------------------------------------------


def test_plan_for_another_assembly_is_rejected():
    expect_error("wrong-assembly", resolve_plan, parse_plan(plan_doc(step("a", (["arm"], (1, 0, 0))), assembly_id="pair")), RIG)


@pytest.mark.parametrize("path", [["link"], ["arm", "nope"], ["arm", "tip", "deeper"], ["rig", "arm"]])
def test_paths_must_match_segment_by_segment(path):
    error = expect_error("unknown-path", resolve_plan, parse_plan(plan_doc(step("ok", (["arm"], (1, 0, 0))), step("bad", (path, (1, 0, 0))))), RIG)
    assert (error.step_id, error.path) == ("bad", tuple(path))


def test_each_input_translation_is_capped():
    # RIG: diagonal 40 mm -> limit 400 mm
    resolve_plan(parse_plan(plan_doc(step("a", (["arm"], (400, 0, 0))))), RIG)
    error = expect_error("offset-too-large", resolve_plan, parse_plan(plan_doc(step("a", (["arm"], (0, 300, 300))))), RIG)
    assert error.path == ("arm",)


def test_summed_offsets_are_capped_but_may_cancel():
    error = expect_error(
        "offset-too-large", resolve_plan,
        parse_plan(plan_doc(step("a", (["arm"], (300, 0, 0)), (["arm", "tip"], (200, 0, 0))))), RIG,
    )
    assert (error.step_id, error.path) == ("a", ("arm", "tip"))
    resolved = resolve_plan(parse_plan(plan_doc(step("a", (["arm"], (400, 0, 0)), (["arm", "tip"], (-400, 0, 0))))), RIG)
    assert resolved.offsets_at(1)[("arm", "tip")] == (0.0, 0.0, 0.0)


def test_offset_limit_has_a_floor_and_a_ceiling():
    assert AssemblyTree("r", (("a",),), 0.0).offset_limit_mm == 10.0
    assert AssemblyTree("r", (("a",),), 0.5).offset_limit_mm == 10.0
    assert AssemblyTree("r", (("a",),), 1e9).offset_limit_mm == 1e6


def test_affected_leaf_budget():
    many = AssemblyTree("r", tuple(("group", f"p{i}") for i in range(MAX_AFFECTED_LEAVES + 1)), 10.0)
    expect_error("too-many-leaves", resolve_plan, parse_plan(plan_doc(step("a", (["group"], (1, 0, 0))), assembly_id="r")), many)
    fits = AssemblyTree("r", tuple(("group", f"p{i}") for i in range(MAX_AFFECTED_LEAVES)) + (("other",),), 10.0)
    assert len(resolve_plan(parse_plan(plan_doc(step("a", (["group"], (1, 0, 0))), assembly_id="r")), fits).leaves) == MAX_AFFECTED_LEAVES


def test_step_output_budget():
    tree = AssemblyTree("r", tuple(("group", f"p{i}") for i in range(10_000)), 10.0)
    steps = [step(f"s{i}", (["group"], (i % 2 + 1, 0, 0))) for i in range(20)]
    assert len(resolve_plan(parse_plan(plan_doc(*steps, assembly_id="r")), tree).steps) == 20  # 200,000 outputs
    steps.append(step("s20", (["group"], (5, 0, 0))))
    expect_error("too-many-outputs", resolve_plan, parse_plan(plan_doc(*steps, assembly_id="r")), tree)


@pytest.mark.parametrize(
    "args",
    [
        ("", (("a",),), 1.0),
        ("r", (), 1.0),
        ("r", (("a",), ("a",)), 1.0),
        ("r", (("a",), ("a", "b")), 1.0),
        ("r", (("a", ""),), 1.0),
        ("r", (("a",),), math.nan),
        ("r", (("a",),), -1.0),
    ],
)
def test_bad_trees_are_refused(args):
    with pytest.raises(ValueError):
        AssemblyTree(*args)


# -- the SDK assembly ---------------------------------------------------------------------------------------


def test_tree_follows_the_sdk_assembly_and_the_preview_order():
    scad = pytest.importorskip("simplecadapi")
    from simplecadapi.scene.preview import compile_preview

    cube = scad.make_part_rpart("cube", scad.make_box_rsolid(2, 2, 2))
    arm = scad.make_assembly_rassembly("arm")
    arm = scad.add_component_rassembly(arm, cube, "tip", scad.make_placement_rplacement((3, 0, 0)))
    pair = scad.make_assembly_rassembly("pair")
    pair = scad.add_component_rassembly(pair, cube, "base", scad.identity_placement_rplacement())
    pair = scad.add_component_rassembly(pair, cube, "lid", scad.make_placement_rplacement((3, 0, 0)))
    pair = scad.add_component_rassembly(pair, arm, "arm", scad.make_placement_rplacement((0, 10, 0)))

    tree = assembly_tree_from_product(pair, diagonal_mm=15.0)
    assert tree.root_id == "pair"
    assert tree.leaves == (("base",), ("lid",), ("arm", "tip"))
    assert [n.node_id for n in compile_preview(pair).nodes] == ["node/pair/" + "/".join(leaf) for leaf in tree.leaves]

    resolved = load_plan(json.dumps(plan_doc(step("a", (["lid"], (20, 0, 0))), step("b", (["arm"], (0, 0, 5))), assembly_id="pair")).encode(), tree)
    assert resolved.offsets_at(2) == {("lid",): (20.0, 0.0, 0.0), ("arm", "tip"): (0.0, 0.0, 5.0)}

    expect_error("not-assembly", assembly_tree_from_product, cube, diagonal_mm=1.0)
    expect_error("not-assembly", assembly_tree_from_product, scad.make_assembly_rassembly("empty"), diagonal_mm=1.0)
