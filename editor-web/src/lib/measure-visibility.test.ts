import { expect, it, vi } from "vitest";
import { emptyMeasurementSelection, type MeasurementCandidate } from "./measure-selection";
import { retainedSelection } from "./measure-visibility";

it("checks the whole entity for cuts and rechecks the applied identity when visibility is unknown", () => {
  const edge = (entityId: string) => ({
    nodeId: "n", entityId, kind: "edge",
    hit: { nodeId: "n", entityId, occurrenceKey: "a", definitionBindingKey: "part", bindingId: "b", kind: "edge" },
  } as MeasurementCandidate);
  const view = {
    isHitCurrent: vi.fn(() => true),
    sectionKeepsEntity: vi.fn((_n: string, _k: string, id: string): boolean | null => id === "A" ? true : false),
    engine: { nodeOccurrence: vi.fn(() => ({ occurrenceKey: "a", definitionBindingKey: "part" })), entityFor: () => null },
  };
  const a = edge("A"), b = edge("B");
  const state = { ...emptyMeasurementSelection(), selected: [a, b], choices: [b] };
  expect(retainedSelection(view, state, "b")).toMatchObject({ selected: [a], choices: [] });
  view.sectionKeepsEntity.mockReturnValue(null);
  expect(retainedSelection(view, state, "b")).toBe(state);
  expect(view.engine.nodeOccurrence).toHaveBeenCalled();
  view.engine.nodeOccurrence.mockReturnValue({ occurrenceKey: "a", definitionBindingKey: "replaced" });
  expect(retainedSelection(view, state, "b").selected).toEqual([]);
  expect(retainedSelection(view, state, "new").selected).toEqual([]);
});
