import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

import type { SceneView } from "@/scene/scene-view";
import {
  commitMeasurementClick, emptyMeasurementSelection, measurementCandidates, measurementKey, toggleMeasuredEntity,
  type MeasurementCandidate, type MeasurementFilter, type MeasurementSelection,
} from "./measure-selection";

export function handleMeasurementEscape(
  event: Pick<KeyboardEvent, "key" | "defaultPrevented" | "target" | "preventDefault" | "stopImmediatePropagation">,
  dismiss: () => void,
): void {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  const target = event.target as Element | null;
  if (target?.closest?.("input, textarea, select, [contenteditable]:not([contenteditable=false]), .cm-editor, [role=dialog]")) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  dismiss();
}

export function useMeasurementSelection(
  viewRef: RefObject<SceneView | null>, sceneVersion: number, blocked: boolean,
) {
  const [active, setActive] = useState(false);
  const [state, setState] = useState(emptyMeasurementSelection);
  const [hover, setHover] = useState<MeasurementCandidate | null>(null);
  const current = useRef(state);
  const update = useCallback((next: MeasurementSelection) => {
    current.current = next;
    setState(next);
  }, []);
  const clear = useCallback(() => {
    update(emptyMeasurementSelection());
    setHover(null);
  }, [update]);
  const stop = useCallback(() => {
    setActive(false);
    clear();
  }, [clear]);
  const start = useCallback(() => {
    clear();
    setActive(true);
  }, [clear]);
  const choose = (hit: MeasurementCandidate) => {
    update(toggleMeasuredEntity(current.current, hit));
    setHover(null);
  };
  const cancelChoices = useCallback(() => {
    update({ ...current.current, choices: [] });
    setHover(null);
  }, [update]);
  const filter = (next: MeasurementFilter) => {
    update({ ...current.current, filter: next, choices: [], rejected: false });
    setHover(null);
  };

  useEffect(() => {
    if (active && blocked) stop();
  }, [active, blocked, stop]);

  useEffect(() => {
    const view = viewRef.current;
    if (!active || blocked || !view) return;
    const canvas = view.engine.domElement;
    const query = (event: PointerEvent) => measurementCandidates(view.pickMeasurementCandidates(event), current.current);
    let frame = 0;
    const leave = () => {
      cancelAnimationFrame(frame);
      setHover(null);
    };
    const move = (event: PointerEvent) => {
      cancelAnimationFrame(frame);
      if (event.buttons || current.current.choices.length) {
        if (event.buttons) setHover(null);
        return;
      }
      frame = requestAnimationFrame(() => {
        const hit = query(event)[0] ?? null;
        setHover((prior) => prior && hit && measurementKey(prior) === measurementKey(hit) ? prior : hit);
      });
    };
    const key = (event: KeyboardEvent) => handleMeasurementEscape(event, () => {
      if (current.current.choices.length) cancelChoices();
      else stop();
    });
    view.setInspectionTool((event) => {
      const candidates = query(event);
      update(commitMeasurementClick(current.current, candidates));
      setHover(candidates[0] ?? null);
    });
    canvas.addEventListener("pointermove", move);
    canvas.addEventListener("pointerleave", leave);
    window.addEventListener("keydown", key, true);
    return () => {
      cancelAnimationFrame(frame);
      view.setInspectionTool(null);
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerleave", leave);
      window.removeEventListener("keydown", key, true);
    };
  }, [active, blocked, sceneVersion, viewRef, update, stop, cancelChoices]);

  useEffect(() => { clear(); }, [sceneVersion, clear]);

  return { active, state, hover, start, stop, clear, choose, cancelChoices, filter, setHover };
}
