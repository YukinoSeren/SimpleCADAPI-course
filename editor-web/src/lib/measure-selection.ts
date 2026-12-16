import type { Vec3 } from "@/scene/scene2";
import type { InspectionHit } from "./inspection-contracts";

export type MeasurementKind = "vertex" | "edge" | "face";
export type MeasurementFilter = "auto" | MeasurementKind;
export type MeasurementCandidate = {
  nodeId: string;
  entityId: string;
  instanceLabel: string;
  kind: MeasurementKind;
  pointWorld: Vec3;
  screenDistance: number;
  depth: number;
  /** The shared hit of this same candidate (E-04); absent when the node is not a bound instance. */
  hit?: InspectionHit;
};

export type MeasurementSelection = {
  selected: MeasurementCandidate[];
  choices: MeasurementCandidate[];
  filter: MeasurementFilter;
  rejected: boolean;
};

const kindRank: Record<MeasurementKind, number> = { vertex: 0, edge: 1, face: 2 };

export function emptyMeasurementSelection(): MeasurementSelection {
  return { selected: [], choices: [], filter: "auto", rejected: false };
}

export function measurementKey(hit: MeasurementCandidate): string {
  return JSON.stringify([hit.nodeId, hit.kind, hit.entityId]);
}

export function measurementCandidates(
  items: readonly MeasurementCandidate[],
  state: MeasurementSelection,
  visible: (hit: MeasurementCandidate) => boolean = () => true,
): MeasurementCandidate[] {
  const selected = new Set(state.selected.map(measurementKey));
  const candidates = items.filter((hit) =>
    visible(hit) && (state.filter === "auto" || state.filter === hit.kind || selected.has(measurementKey(hit))),
  );
  candidates.sort((a, b) =>
    kindRank[a.kind] - kindRank[b.kind] ||
    a.screenDistance - b.screenDistance || a.depth - b.depth ||
    measurementKey(a).localeCompare(measurementKey(b)),
  );
  const kind = candidates[0]?.kind;
  const distinct = new Map<string, MeasurementCandidate>();
  for (const hit of candidates) {
    if (hit.kind !== kind) break;
    const key = measurementKey(hit);
    if (!distinct.has(key)) distinct.set(key, hit);
  }
  return [...distinct.values()];
}

export function toggleMeasuredEntity(
  state: MeasurementSelection,
  hit: MeasurementCandidate,
): MeasurementSelection {
  const key = measurementKey(hit);
  const matching = state.selected.some((item) => measurementKey(item) === key);
  if (matching) {
    return { ...state, selected: state.selected.filter((item) => measurementKey(item) !== key), choices: [], rejected: false };
  }
  if (state.selected.length === 2) return { ...state, choices: [], rejected: true };
  return { selected: [...state.selected, hit], choices: [], filter: "auto", rejected: false };
}

export function commitMeasurementClick(
  state: MeasurementSelection,
  candidates: MeasurementCandidate[],
): MeasurementSelection {
  if (!candidates.length) return state;
  if (candidates.length === 1) return toggleMeasuredEntity(state, candidates[0]);
  return { ...state, choices: candidates, rejected: false };
}

/** Explicitly switching to measurement releases the unconfirmed hole before activation. */
export function activateMeasurement(
  guards: { blocked: boolean; placingHole: boolean },
  cancelHole: () => void,
  activate: () => void,
): void {
  if (guards.blocked) return;
  if (guards.placingHole) cancelHole();
  activate();
}
