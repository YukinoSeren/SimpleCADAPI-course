import * as THREE from "three";
import { describe, expect, it } from "vitest";

import parity from "../../../test/fixtures/explode_steps/parity.json";
import { placementMatrix } from "../scene/cad-three";
import { displayMatrix, type Vec3Mm } from "../scene/explode-pose";
import {
  bindExplodePlan,
  createExplodeSession,
  explodePhase,
  isCurrentExplodeRun,
  offsetsAtStep,
  parseResolvedPlan,
  requestExplodeStep,
  sampleExplode,
  settleExplode,
  type ExplodeBinding,
  type ExplodeMotion,
  type ExplodeSession,
  type ResolvedExplodePlan,
} from "./explode-steps";

type Case = (typeof parity.cases)[number];
type PlanStep = { id: string; label: string; description?: string };

/** The wire form a parity case expects (built the same way in test/test_explode_steps.py). */
function wireFromCase(c: Case) {
  return {
    format: "simplecadapi.explode.resolved",
    version: 1,
    assemblyId: c.plan.assemblyId,
    planRevision: c.expectedPlanRevision,
    leaves: c.expectedLeaves,
    steps: (c.plan.steps as PlanStep[]).map((s, i) => ({
      id: s.id,
      label: s.label,
      ...(s.description !== undefined ? { description: s.description } : {}),
      offsetsMm: c.expectedOffsetsMm[i],
    })),
  };
}

const rigCase = parity.cases.find((c) => c.tree.rootId === "rig")!;
const legacyNodeId = (root: string) => (path: readonly string[]) => `node/${root}/${path.join("/")}`;

function parsed(wire: unknown): ResolvedExplodePlan {
  const result = parseResolvedPlan(wire);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function bound(c: Case = rigCase): ExplodeBinding {
  const result = bindExplodePlan(parsed(wireFromCase(c)), legacyNodeId(c.tree.rootId));
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

const SMOOTH: ExplodeMotion = { durationMs: 400, reducedMotion: false };
const INSTANT: ExplodeMotion = { durationMs: 400, reducedMotion: true };

describe("parity with the server expansion", () => {
  for (const c of parity.cases) {
    it(c.name, () => {
      const binding = bound(c);
      expect(binding.nodeIds).toEqual(c.expectedLeaves.map((leaf) => legacyNodeId(c.tree.rootId)(leaf)));
      expect(binding.stepCount).toBe(c.plan.steps.length);
      expect(offsetsAtStep(binding, 0)).toEqual(c.expectedLeaves.map(() => [0, 0, 0]));
      c.expectedOffsetsMm.forEach((offsets, i) => expect(offsetsAtStep(binding, i + 1)).toEqual(offsets));
      expect(() => offsetsAtStep(binding, c.plan.steps.length + 1)).toThrow(RangeError);
      expect(() => offsetsAtStep(binding, 0.5)).toThrow(RangeError);
    });
  }

  it("keeps an optional description and freezes what it returns", () => {
    const plan = parsed(wireFromCase(rigCase));
    expect(plan.steps[1].description).toBe("the tip slides out of the arm");
    expect("description" in plan.steps[0]).toBe(false);
    expect(Object.isFrozen(plan.steps[0].offsetsMm[0])).toBe(true);
  });
});

describe("checking a published plan", () => {
  const good = () => structuredClone(wireFromCase(rigCase)) as Record<string, any>;
  const rejects: [string, (w: Record<string, any>) => unknown][] = [
    ["not an object", () => []],
    ["unknown field", (w) => ({ ...w, extra: 1 })],
    ["missing field", (w) => { delete w.leaves; return w; }],
    ["wrong format", (w) => ({ ...w, format: "simplecadapi.explode" })],
    ["wrong version", (w) => ({ ...w, version: 2 })],
    ["empty assembly id", (w) => ({ ...w, assemblyId: "" })],
    ["revision not a digest", (w) => ({ ...w, planRevision: "sha256:abc" })],
    ["no leaves", (w) => ({ ...w, leaves: [] })],
    ["duplicate leaf", (w) => ({ ...w, leaves: [w.leaves[0], w.leaves[0], w.leaves[2]] })],
    ["empty leaf path", (w) => ({ ...w, leaves: [[], ...w.leaves.slice(1)] })],
    ["leaf too deep", (w) => ({ ...w, leaves: [Array(17).fill("s"), ...w.leaves.slice(1)] })],
    ["segment over 128 bytes", (w) => ({ ...w, leaves: [["壳".repeat(43)], ...w.leaves.slice(1)] })],
    ["segment not a string", (w) => ({ ...w, leaves: [[3], ...w.leaves.slice(1)] })],
    ["no steps", (w) => ({ ...w, steps: [] })],
    ["too many steps", (w) => ({ ...w, steps: Array.from({ length: 101 }, (_, i) => ({ ...w.steps[0], id: `s${i}` })) })],
    ["step unknown field", (w) => { w.steps[0].color = 1; return w; }],
    ["duplicate step id", (w) => { w.steps[1].id = w.steps[0].id; return w; }],
    ["empty label", (w) => { w.steps[0].label = ""; return w; }],
    ["description not a string", (w) => { w.steps[0].description = 3; return w; }],
    ["offsets misaligned", (w) => { w.steps[0].offsetsMm.pop(); return w; }],
    ["offset with two numbers", (w) => { w.steps[0].offsetsMm[0] = [1, 2]; return w; }],
    ["offset NaN", (w) => { w.steps[0].offsetsMm[0] = [NaN, 0, 0]; return w; }],
    ["offset Infinity", (w) => { w.steps[0].offsetsMm[0] = [Infinity, 0, 0]; return w; }],
    ["offset string", (w) => { w.steps[0].offsetsMm[0] = ["1", 0, 0]; return w; }],
    ["offset boolean", (w) => { w.steps[0].offsetsMm[0] = [true, 0, 0]; return w; }],
    ["offset over 1e6 mm", (w) => { w.steps[0].offsetsMm[0] = [8e5, 8e5, 0]; return w; }],
  ];
  for (const [name, edit] of rejects) {
    it(`rejects: ${name}`, () => {
      const result = parseResolvedPlan(edit(good()));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBeTruthy();
    });
  }

  it("bounds steps x leaves, inclusive", () => {
    const leaves = Array.from({ length: 10_000 }, (_, i) => ["group", `p${i}`]);
    const offsets = leaves.map(() => [1, 0, 0]);
    const wire = (count: number) => ({ ...good(), leaves, steps: Array.from({ length: count }, (_, i) => ({ id: `s${i}`, label: "s", offsetsMm: offsets })) });
    expect(parseResolvedPlan(wire(20)).ok).toBe(true);
    expect(parseResolvedPlan(wire(21)).ok).toBe(false);
    expect(parseResolvedPlan({ ...wire(1), leaves: [...leaves, ["x"]], steps: [{ id: "s", label: "s", offsetsMm: [...offsets, [0, 0, 0]] }] }).ok).toBe(false);
  });

  it("accepts every label the server accepts: 200 astral characters, odd whitespace", () => {
    const w = good();
    w.steps[0].label = "\u{1F527}".repeat(200);
    w.steps[1].label = "\uFEFF";
    expect(parseResolvedPlan(w).ok).toBe(true);
    w.steps[0].label = "\u{1F527}".repeat(201);
    expect(parseResolvedPlan(w).ok).toBe(false);
  });

  it("normalises -0", () => {
    const w = good();
    w.steps[0].offsetsMm[2] = [-0, 0, -0];
    expect(Object.is(parsed(w).steps[0].offsetsMm[2][0], 0)).toBe(true);
  });
});

describe("binding to drawn nodes", () => {
  it("rejects a leaf with no node and two leaves on one node", () => {
    const plan = parsed(wireFromCase(rigCase));
    const missing = bindExplodePlan(plan, (path) => (path[0] === "cover" ? null : `n/${path.join("/")}`));
    expect(missing.ok).toBe(false);
    const shared = bindExplodePlan(plan, (path) => `n/${path[0]}`);
    expect(shared.ok).toBe(false);
  });
});

describe("the step session", () => {
  it("starts assembled and walks next / previous / reset with ends that do nothing", () => {
    const binding = bound();
    let s = createExplodeSession(binding);
    expect([s.target, s.runId, explodePhase(s, 0)]).toEqual([0, 0, "assembled"]);
    expect(requestExplodeStep(s, "previous", 0, INSTANT)).toBe(s);
    expect(requestExplodeStep(s, "reset", 0, INSTANT)).toBe(s);
    for (let i = 1; i <= binding.stepCount; i += 1) {
      s = requestExplodeStep(s, "next", 0, INSTANT);
      expect(s.target).toBe(i);
      expect(sampleExplode(s, 0).offsets).toBe(offsetsAtStep(binding, i));
    }
    expect(explodePhase(s, 0)).toBe("exploded");
    expect(requestExplodeStep(s, "next", 0, INSTANT)).toBe(s);
    s = requestExplodeStep(s, "reset", 0, INSTANT);
    expect([s.target, explodePhase(s, 0)]).toEqual([0, "assembled"]);
    expect(requestExplodeStep(s, { goto: 99 }, 0, INSTANT).target).toBe(binding.stepCount);
    expect(requestExplodeStep(s, { goto: -3 }, 0, INSTANT)).toBe(s);
    expect(() => requestExplodeStep(s, { goto: 1.5 }, 0, INSTANT)).toThrow(RangeError);
  });

  it("animates smoothly and lands on the plan's own offsets", () => {
    const binding = bound();
    const s = requestExplodeStep(createExplodeSession(binding), "next", 1000, SMOOTH);
    expect(s.run).not.toBeNull();
    expect(explodePhase(s, 1000)).toBe("transition");
    expect(sampleExplode(s, 1000).offsets).toEqual(offsetsAtStep(binding, 0));
    const middle = sampleExplode(s, 1200);
    expect(middle.settled).toBe(false);
    expect(middle.offsets[0][2]).toBeCloseTo(5, 12); // smoothstep(0.5) = 0.5 of 10 mm
    const quarter = sampleExplode(s, 1100).offsets[0][2];
    expect(quarter).toBeGreaterThan(0);
    expect(quarter).toBeLessThan(2.5); // eased: slow at the start
    const end = sampleExplode(s, 1400);
    expect(end.settled).toBe(true);
    expect(end.offsets).toBe(offsetsAtStep(binding, 1));
    const settled = settleExplode(s, 1400);
    expect([settled.run, settled.runId, settled.target]).toEqual([null, s.runId, 1]);
    expect(settleExplode(s, 1399)).toBe(s);
  });

  it("reversing mid-way starts from what is shown, counts from the latest target, and retires the old run", () => {
    const binding = bound();
    let s = requestExplodeStep(createExplodeSession(binding), "next", 0, SMOOTH);
    s = requestExplodeStep(s, "next", 100, SMOOTH); // a quick second click counts from target 1
    expect(s.target).toBe(2);
    const oldRun = s.runId;
    const shown = sampleExplode(s, 260).offsets;
    const back = requestExplodeStep(s, "previous", 260, SMOOTH);
    expect(back.target).toBe(1);
    expect(sampleExplode(back, 260).offsets).toEqual(shown);
    expect(isCurrentExplodeRun(back, oldRun)).toBe(false);
    expect(isCurrentExplodeRun(back, back.runId)).toBe(true);
    expect(sampleExplode(back, 660).offsets).toBe(offsetsAtStep(binding, 1));
  });

  it("reduced motion and a zero duration jump straight to the step", () => {
    const binding = bound();
    for (const motion of [INSTANT, { durationMs: 0, reducedMotion: false }]) {
      const s = requestExplodeStep(createExplodeSession(binding), "next", 0, motion);
      expect(s.run).toBeNull();
      expect(sampleExplode(s, 0)).toEqual({ offsets: offsetsAtStep(binding, 1), settled: true });
    }
  });

  it("100 rounds of steps, quick reversals and resets end exactly on the assembled matrices", () => {
    const binding = bound();
    // a rotated parent and a rotated model root, as in explode-pose.test.ts
    const assembled = binding.nodeIds.map((_, i) =>
      placementMatrix({ origin: [14 + i, 5, 0], x_axis: [0, 1, 0], y_axis: [-1, 0, 0], z_axis: [0, 0, 1] }),
    );
    const draw = (offsets: readonly Vec3Mm[]) => offsets.map((d, i) => displayMatrix(assembled[i], d).elements);
    let s: ExplodeSession = createExplodeSession(binding);
    let now = 0;
    for (let round = 0; round < 100; round += 1) {
      for (const [action, wait] of [["next", 400], ["next", 150], ["previous", 90], ["next", 400], ["next", 30], ["previous", 400], ["reset", 210]] as const) {
        s = requestExplodeStep(s, action, now, round % 3 === 0 ? { durationMs: 333, reducedMotion: false } : SMOOTH);
        now += wait;
        draw(sampleExplode(s, now).offsets);
        s = settleExplode(s, now);
      }
      now += 1000;
      s = settleExplode(s, now);
      expect(s.target).toBe(0);
      expect(sampleExplode(s, now).offsets).toEqual(offsetsAtStep(binding, 0));
      expect(draw(sampleExplode(s, now).offsets)).toEqual(assembled.map((m) => m.elements));
    }
    s = requestExplodeStep(s, { goto: 3 }, now, SMOOTH);
    s = settleExplode(s, now + 400);
    const fresh = offsetsAtStep(binding, 3).map((d, i) => displayMatrix(assembled[i], d).elements);
    expect(draw(sampleExplode(s, now + 400).offsets)).toEqual(fresh);
    // arm/tip at step 3 is (5, 0, 10) mm: glTF (+0.005, +0.010, -0) m on top of B's translation
    const expected = new THREE.Matrix4().copy(assembled[1]);
    expected.elements[12] += 0.005;
    expected.elements[13] += 0.01;
    expect(fresh[1]).toEqual(expected.elements);
  });
});
