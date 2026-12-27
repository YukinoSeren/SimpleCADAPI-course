// The explode tool slot of the code-mode viewport (E-05): plays the plan the viewport's model was published with, and
// tells the renderer what its presented frames are of (session, binding, explode step).

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";

import type { ExplodeAction } from "@/lib/explode-steps";
import type { PlanError, PreviewState, PreviewStateStore } from "@/lib/preview-state";
import { ExplodePlayer, type ExplodeSource } from "@/scene/explode-player";
import type { FrameContext } from "@/scene/presented-frame";
import type { SceneView } from "@/scene/scene-view";

/** Why there is a plan the viewport does not play (absent and waiting plans say nothing: there is nothing to fix). */
export type ExplodeNotice = { kind: "invalid"; error: PlanError };

const modelKey = (state: PreviewState) =>
  `${state.serverInstanceId}|${state.activationEpoch}|${state.kernelEpoch}|${state.modelPublishId}|${state.bindingId ?? ""}`;

/** The plan to play: only a ready plan of the model the viewport shows. */
export function explodeSourceOf(store: PreviewStateStore): { source: ExplodeSource | null; notice: ExplodeNotice | null } {
  const state = store.shownState();
  if (!state) return { source: null, notice: null };
  if (state.planStatus === "ready" && state.plan) return { source: { plan: state.plan, modelKey: modelKey(state) }, notice: null };
  if (state.planStatus === "invalid" && state.planError) return { source: null, notice: { kind: "invalid", error: state.planError } };
  return { source: null, notice: null };
}

/** What a frame prepared now is of: the shown model's session and binding, and the step the player last wrote. */
export function frameContextOf(store: PreviewStateStore, player: ExplodePlayer | null): FrameContext {
  const state = store.shownState();
  return {
    binding: state
      ? {
          session: {
            serverInstanceId: state.serverInstanceId,
            workspaceId: state.workspaceId,
            notebookKey: state.notebookKey,
            activationEpoch: state.activationEpoch,
            kernelEpoch: state.kernelEpoch,
            modelPublishId: state.modelPublishId,
          },
          bindingId: state.bindingId,
          bindingStatus: state.bindingStatus,
        }
      : null,
    explode: state ? player?.frameExplode() ?? null : null,
  };
}

/** The panel's keys: arrows and page keys step, Home resets.  null: not a step key. */
export function explodeKeyAction(key: string): ExplodeAction | null {
  if (key === "ArrowRight" || key === "ArrowDown" || key === "PageDown") return "next";
  if (key === "ArrowLeft" || key === "ArrowUp" || key === "PageUp") return "previous";
  if (key === "Home") return "reset";
  return null;
}

const EXPLODE_MS = 450;
const reducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;


/** The invalid plan of the model on screen (a stable object per state: the store parses each state once). */
export function explodePlanError(store: PreviewStateStore): PlanError | null {
  const state = store.shownState();
  return state?.planStatus === "invalid" ? state.planError : null;
}

/** `blocked`: another tool owns the viewport (or the editor is not in code mode): parts go back and steps wait. */
export function useExplodeSteps(
  viewRef: React.MutableRefObject<SceneView | null>,
  previewState: PreviewStateStore,
  sceneVersion: number,
  blocked: boolean,
) {
  // one player for the page; it follows the renderer on screen
  const [player] = useState(() => new ExplodePlayer(null, { motion: () => ({ durationMs: EXPLODE_MS, reducedMotion: reducedMotion() }) }));
  // leaving puts the parts back (reversible: StrictMode runs this once and attaches again)
  useEffect(() => () => player.attach(null), [player]);

  // the renderer: the viewport mounts it before the page's effects run, and a remounted one shows a new scene version
  useEffect(() => {
    const engine = viewRef.current?.engine ?? null;
    player.attach(engine);
    if (!engine) return;
    engine.setFrameContext(() => frameContextOf(previewState, player));
    return () => engine.setFrameContext(null);
  }, [player, viewRef, previewState, sceneVersion]);

  // the plan follows the publish state and the scene on screen
  useEffect(() => {
    const sync = () => player.setSource(explodeSourceOf(previewState).source);
    sync();
    return previewState.subscribe(sync);
  }, [player, previewState, sceneVersion]);

  useEffect(() => {
    player.setBlocked(blocked);
  }, [player, blocked]);

  const subscribe = useCallback((listener: () => void) => player.subscribe(listener), [player]);
  const state = useSyncExternalStore(subscribe, () => player.state);
  const subscribeState = useCallback((listener: () => void) => previewState.subscribe(listener), [previewState]);
  const planError = useSyncExternalStore(subscribeState, () => explodePlanError(previewState));
  const notice = useMemo<ExplodeNotice | null>(() => (planError ? { kind: "invalid", error: planError } : null), [planError]);
  const request = useCallback((action: ExplodeAction) => player.request(action), [player]);
  /** IA-05 import commit: put every part back to the assembly at once (no transition frames). */
  const resetInstant = useCallback(() => player.request("reset", { instant: true }), [player]);
  /** IA-05 P1 rollback: return to a saved step at once, without transition frames. */
  const restoreInstant = useCallback((target: number) => {
    const view = player.state;
    if (view.status !== "ready") return;
    const step = Math.max(0, Math.min(Math.trunc(target), view.stepCount));
    player.request("reset", { instant: true });
    for (let index = 0; index < step; index++) player.request("next", { instant: true });
  }, [player]);
  return { state, notice, request, resetInstant, restoreInstant };
}
