import type { SceneView } from "@/scene/scene-view";
import type { MeasurementCandidate, MeasurementSelection } from "./measure-selection";

type View = Pick<SceneView, "isHitCurrent" | "sectionKeepsEntity"> & {
  engine: Pick<SceneView["engine"], "nodeOccurrence" | "entityFor">;
};

/** A clipped click anchor is not a clipped entity. A missing geometry test is not a negative one. */
export function retainedSelection(view: View, state: MeasurementSelection, binding: string): MeasurementSelection {
  const retained = ({ nodeId, entityId, kind, hit }: MeasurementCandidate) => {
    if (!hit || hit.bindingId !== binding || !view.isHitCurrent(hit)) return false;
    const kept = view.sectionKeepsEntity(nodeId, kind, entityId);
    if (kept !== null) return kept;
    // During geometry replacement S-04 may have no segments yet. Check the applied instance
    // and sidecar independently; missing geometry can be checked again onGeometryChanged.
    const occurrence = view.engine.nodeOccurrence(nodeId);
    const entity = view.engine.entityFor(nodeId, entityId);
    return occurrence?.definitionBindingKey === hit.definitionBindingKey &&
      occurrence.occurrenceKey === hit.occurrenceKey && hit.entityId === entityId && hit.kind === kind &&
      (!entity || entity.kind === kind);
  };
  const selected = state.selected.filter(retained);
  const choices = state.choices.filter(retained);
  if (selected.length === state.selected.length && choices.length === state.choices.length) return state;
  return { ...state, selected: selected.length === state.selected.length ? state.selected : selected, choices, rejected: false };
}
