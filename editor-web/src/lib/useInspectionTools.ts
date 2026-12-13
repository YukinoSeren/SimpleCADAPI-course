import { useCallback, useRef } from "react";

import type { PickResult } from "@/scene/scene-view";

type PickGuards = {
  placing: boolean;
  drawing: boolean;
  placingHole: boolean;
  choosingSketchFace: boolean;
  sketching: boolean;
};

type PickSketchFace = (result: PickResult) => Promise<void>;
type PickGeometry = (result: PickResult) => void;

export function dispatchInspectionPick(
  guards: PickGuards,
  result: PickResult,
  pickSketchFace: PickSketchFace,
  pickGeometry: PickGeometry,
): void {
  // The placers and curve drawer handle their own viewport clicks.
  if (guards.placing || guards.drawing || guards.placingHole) return;
  if (guards.choosingSketchFace) {
    void pickSketchFace(result);
    return;
  }
  if (guards.sketching) return;
  pickGeometry(result);
}

/** Route a viewport pick using the current drawing and placement state. */
export function useInspectionTools(guards: PickGuards, pickSketchFace: PickSketchFace, pickGeometry: PickGeometry) {
  const guardsRef = useRef(guards);
  guardsRef.current = guards;

  return useCallback((result: PickResult) => {
    dispatchInspectionPick(guardsRef.current, result, pickSketchFace, pickGeometry);
  }, [pickSketchFace, pickGeometry]);
}
