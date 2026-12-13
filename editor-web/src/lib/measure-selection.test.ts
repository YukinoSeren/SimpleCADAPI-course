import { describe, expect, it } from "vitest";
import {
  activateMeasurement, commitMeasurementClick, emptyMeasurementSelection, measurementCandidates, toggleMeasuredEntity,
  type MeasurementCandidate,
} from "./measure-selection";

const hit = (entityId: string, extra: Partial<MeasurementCandidate> = {}): MeasurementCandidate => ({
  nodeId: "part/one", entityId, instanceLabel: "Part 1", kind: "vertex",
  pointWorld: [0, 0, 0], screenDistance: 0, depth: 1, ...extra,
});

describe("measurement selection", () => {
  it("keeps the selected pair if a third object or empty space is clicked", () => {
    const [a, b, c] = ["A", "B", "C"].map((id) => hit(id));
    const aOnly = commitMeasurementClick(emptyMeasurementSelection(), [a]);
    const ab = commitMeasurementClick(aOnly, [b]);
    const rejected = commitMeasurementClick(ab, [c]);
    expect(rejected).toMatchObject({ selected: [a, b], rejected: true });
    expect(commitMeasurementClick(rejected, [])).toBe(rejected);
    const backToA = commitMeasurementClick(rejected, [b]);
    expect(backToA.selected).toEqual([a]);
    expect(commitMeasurementClick(backToA, [c]).selected).toEqual([a, c]);
  });

  it("ranks the visible candidates by type, screen distance and depth then deduplicates by instance", () => {
    const a = hit("A", { screenDistance: 3 });
    const nearerA = hit("A", { screenDistance: 1 });
    const otherInstance = hit("A", { nodeId: "part/two", screenDistance: 1, depth: 0.5 });
    const edge = hit("E", { kind: "edge" });
    const hidden = hit("hidden");
    const state = emptyMeasurementSelection();
    expect(measurementCandidates([a, hidden, otherInstance, edge, nearerA], state, (item) => item !== hidden))
      .toEqual([otherInstance, nearerA]);
    const choosing = commitMeasurementClick(state, [otherInstance, nearerA]);
    expect(choosing.selected).toEqual([]);
    expect(choosing.choices).toEqual([otherInstance, nearerA]);
    expect(toggleMeasuredEntity(choosing, nearerA).selected).toEqual([nearerA]);
  });

  it("uses a temporary filter for new entities but permits removing existing ones", () => {
    const edge = hit("E", { kind: "edge" });
    const face = hit("F", { kind: "face" });
    const state = { ...emptyMeasurementSelection(), selected: [edge], filter: "face" as const };
    expect(measurementCandidates([edge, face, hit("B")], state)).toEqual([edge]);
    const removed = toggleMeasuredEntity(state, edge);
    expect(removed.filter).toBe("face");
    expect(measurementCandidates([edge, face, hit("B")], removed)).toEqual([face]);
    expect(toggleMeasuredEntity(removed, face)).toMatchObject({ selected: [face], filter: "auto" });
  });
});

it("releases a pending hole before activating measurement and respects other active tools", () => {
  const calls: string[] = [];
  const cancelHole = () => { calls.push("cancel-hole"); };
  const activate = () => { calls.push("measure"); };
  activateMeasurement({ blocked: true, placingHole: true }, cancelHole, activate);
  expect(calls).toEqual([]);
  activateMeasurement({ blocked: false, placingHole: true }, cancelHole, activate);
  expect(calls).toEqual(["cancel-hole", "measure"]);
});
