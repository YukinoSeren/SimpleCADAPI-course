import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { SceneView } from "@/scene/scene-view";
import { MeasureLayer } from "@/scene/layers/measure-layer";
import { MeasurementCleanup } from "./measure-cleanup";
import type { InspectionSwitch } from "./inspection-switch";
import { MeasureSession, emptyMeasureState } from "./measure-session";
import { retainedSelection } from "./measure-visibility";
import type { PreviewStateStore } from "./preview-state";
import {
  commitMeasurementClick, emptyMeasurementSelection, measurementCandidates, measurementKey, toggleMeasuredEntity,
  type MeasurementCandidate, type MeasurementFilter, type MeasurementSelection,
} from "./measure-selection";

export function useMeasurementSelection(
  viewRef: RefObject<SceneView | null>, sceneVersion: number, tools: InspectionSwitch, preview: PreviewStateStore,
) {
  const [release, setRelease] = useState<(() => void) | null>(null);
  const [state, setState] = useState(emptyMeasurementSelection);
  const [hover, setHover] = useState<MeasurementCandidate | null>(null);
  const [result, setResult] = useState(emptyMeasureState);
  const [notice, setNotice] = useState<"clipped" | "assembly" | null>(null);
  const [ready, setReady] = useState(false);
  const [cleanup] = useState(() => new MeasurementCleanup());
  const current = useRef(state);
  const session = useRef<MeasureSession | null>(null);
  const layer = useRef<MeasureLayer | null>(null);
  const update = useCallback((next: MeasurementSelection) => {
    if (next.selected !== current.current.selected) {
      layer.current?.clear();
      session.current?.setSelection(next.selected);
    }
    current.current = next;
    setState(next);
  }, []);
  const clear = useCallback(() => {
    update(emptyMeasurementSelection());
    setHover(null);
  }, [update]);
  const choose = (candidate: MeasurementCandidate) => {
    if (!current.current.selected.includes(candidate) && !current.current.choices.includes(candidate)) return;
    update(toggleMeasuredEntity(current.current, candidate));
    setHover(null);
  };
  const cancelChoices = () => {
    if (!current.current.choices.length) return false;
    update({ ...current.current, choices: [] });
    setHover(null);
    return true;
  };
  const filter = (next: MeasurementFilter) => {
    update({ ...current.current, filter: next, choices: [], rejected: false });
    setHover(null);
  };

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const unmount = cleanup.mount(view.engine);
    const dimensions = new MeasureLayer(view, setNotice);
    layer.current = dimensions;
    return () => {
      dimensions.dispose();
      layer.current = null;
      unmount();
    };
  }, [cleanup, viewRef]);

  // Viewport's selection effect runs before this parent effect. Do not stamp a button-click time
  // or the previous frame, which can still contain selected entities and vertex highlights.
  useEffect(() => { if (!release) cleanup.afterOverlays(); }, [cleanup, release, state]);

  useLayoutEffect(() => {
    if (tools.active === "measurement") clear();
  }, [sceneVersion, tools, clear]);

  const start = () => {
    const view = viewRef.current;
    if (!view) return;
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
        if (!preview.gate().allowed) return;
        const hit = query(event)[0] ?? null;
        setHover(prior => prior && hit && measurementKey(prior) === measurementKey(hit) ? prior : hit);
      });
    };

    let binding: string | null = null;
    let identity: string | null = null;
    const syncPreview = () => {
      const gate = preview.gate();
      const applied = gate.allowed ? gate.state : null;
      const next = applied && JSON.stringify([
        applied.serverInstanceId, applied.activationEpoch, applied.kernelEpoch, applied.bindingId,
      ]);
      if (!next || next !== identity) {
        leave();
        clear();
      }
      identity = next;
      binding = applied?.bindingId ?? null;
      setReady(!!binding);
    };
    let clipTarget = view.getSectionClip()?.nodeId;
    const syncVisibility = () => {
      if (!binding) return;
      leave();
      const target = view.getSectionClip()?.nodeId;
      const retained = retainedSelection(view, current.current, binding);
      // Changing targets can detach the group that held the highlights. Rebuild them without a new query.
      if (target !== clipTarget && retained.selected === current.current.selected) {
        current.current = { ...retained, selected: [...retained.selected] };
        setState(current.current);
      } else if (retained !== current.current) update(retained);
      clipTarget = target;
    };
    const subscriptions: (() => void)[] = [];
    const stop = tools.activateMeasurement({
      onEnter() {
        cleanup.start();
        session.current = new MeasureSession(view, preview, setResult);
        syncPreview();
        subscriptions.push(preview.subscribe(syncPreview), view.onSectionClipChanged(syncVisibility),
          view.engine.onGeometryChanged(syncVisibility));
        canvas.addEventListener("pointermove", move);
        canvas.addEventListener("pointerleave", leave);
      },
      click(event) {
        if (!preview.gate().allowed) return;
        cancelAnimationFrame(frame);
        const candidates = query(event);
        update(commitMeasurementClick(current.current, candidates));
        setHover(candidates[0] ?? null);
      },
      cancelChoices,
      onExit() {
        subscriptions.forEach(unsubscribe => unsubscribe());
        canvas.removeEventListener("pointermove", move);
        canvas.removeEventListener("pointerleave", leave);
        leave();
        session.current?.dispose();
        session.current = null;
        clear();
        setResult(emptyMeasureState);
        setRelease(null);
        cleanup.exit();
      },
    });
    if (tools.active === "measurement") setRelease(() => stop);
  };

  const draw = useCallback((row: Parameters<MeasureLayer["show"]>[0] | null, label: string) => {
    if (row && session.current) layer.current?.show(row, label);
    else layer.current?.clear();
  }, []);

  /** P1 rollback: the live measurement tool state a failed import commit would clear. */
  const snapshot = () => ({ active: release !== null, state: current.current, result, notice });
  const restore = (saved: ReturnType<typeof snapshot>) => {
    if (!saved.active) return;
    if (tools.active !== "measurement") start();
    update(saved.state);
    setResult(saved.result);
    setNotice(saved.notice);
  };
  return {
    active: !!release, state, hover, start, stop: release, clear, choose, cancelChoices, filter, setHover,
    result, draw, ready, notice, retry: () => session.current?.retry(), readCleanup: cleanup.read, snapshot, restore,
  };
}
