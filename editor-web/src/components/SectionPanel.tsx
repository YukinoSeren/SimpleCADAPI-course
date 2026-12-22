import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import * as THREE from "three";
import { Crosshair, Eye, EyeOff, FlipHorizontal2, RotateCcw, Scissors, Target, X } from "lucide-react";

import { type LocalBoundsMm, type SectionAxis } from "@/components/SectionHandle";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import { isSurfaceNode } from "@/lib/preview";
import type { SectionContourState, SectionPlaneLocal, SectionSamplingOptions } from "@/lib/section";
import { fitDistanceMm } from "@/lib/sketch-view";
import { cn } from "@/lib/utils";
import type { Pose } from "@/scene/camera-rig";
import { GLTF_TO_CAD } from "@/scene/cad-three";
import { localCadNormalToWorld, localCadPointToWorld } from "@/scene/explode-pose";
import type { SceneNode } from "@/scene/scene2";
import type { SceneView } from "@/scene/scene-view";

export type { LocalBoundsMm, SectionAxis };

export const SECTION_DEBOUNCE_MS = 120;
export const SECTION_LOOK_AT_MS = 300;
export const DEFAULT_SECTION_SAMPLING: SectionSamplingOptions = Object.freeze({
  max_chord_error_mm: 0.01,
});

const CARD = "border-2 border-primary bg-popover/95 shadow-[4px_4px_0_var(--shadow-hard)] backdrop-blur-sm";
const AXES: readonly SectionAxis[] = ["x", "y", "z"];

function roundMm(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function axisIndex(axis: SectionAxis): 0 | 1 | 2 {
  return axis === "x" ? 0 : axis === "y" ? 1 : 2;
}

/**
 * Compute a target node's part-local CAD bounding box (mm) directly from its own
 * mesh vertices (`GLTF_TO_CAD`), completely independent of assembly placement or explode offsets.
 */
export function computeNodeLocalBoundsMm(nodeObject: THREE.Object3D | undefined, nodeId?: string): LocalBoundsMm | null {
  if (!nodeObject) return null;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let found = false;
  const v = new THREE.Vector3();

  const visit = (object: THREE.Object3D): void => {
    if (object.name === "entity-overlay") return;
    if (
      object !== nodeObject &&
      nodeId !== undefined &&
      typeof object.userData.nodeId === "string" &&
      object.userData.nodeId !== nodeId
    ) {
      return;
    }
    if (object instanceof THREE.Mesh && object.userData.pickable !== false && (object.layers.mask & 1) !== 0) {
      const pos = object.geometry?.getAttribute?.("position");
      if (pos && pos.count > 0) {
        for (let i = 0; i < pos.count; i += 1) {
          v.fromBufferAttribute(pos, i).applyMatrix4(GLTF_TO_CAD);
          if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)) continue;
          if (v.x < minX) minX = v.x;
          if (v.y < minY) minY = v.y;
          if (v.z < minZ) minZ = v.z;
          if (v.x > maxX) maxX = v.x;
          if (v.y > maxY) maxY = v.y;
          if (v.z > maxZ) maxZ = v.z;
          found = true;
        }
      }
    }
    for (const child of object.children) visit(child);
  };
  visit(nodeObject);

  if (!found) return null;
  return {
    min: [roundMm(minX), roundMm(minY), roundMm(minZ)],
    max: [roundMm(maxX), roundMm(maxY), roundMm(maxZ)],
    center: [roundMm((minX + maxX) / 2), roundMm((minY + maxY) / 2), roundMm((minZ + maxZ) / 2)],
  };
}

/**
 * Slider bounds (mm) along `axis`: part-local span extended by 15% on both ends so
 * full-keep and full-clip empty sections are always reachable (e.g. 0..60 mm -> -9..+69 mm).
 */
export function axisSliderRangeMm(
  bounds: LocalBoundsMm,
  axis: SectionAxis,
): { readonly min: number; readonly max: number; readonly center: number } {
  const idx = axisIndex(axis);
  const lo = bounds.min[idx];
  const hi = bounds.max[idx];
  const span = Math.max(hi - lo, 0);
  const pad = span > 0 ? span * 0.15 : 5;
  return {
    min: roundMm(lo - pad),
    max: roundMm(hi + pad),
    center: roundMm((lo + hi) / 2),
  };
}

/** Construct the target-local CAD mm section plane from `(bounds, axis, offsetMm, flipped)`. */
export function planeForAxisOffset(
  bounds: LocalBoundsMm,
  axis: SectionAxis,
  offsetMm: number,
  flipped: boolean,
): SectionPlaneLocal {
  const origin: [number, number, number] = [bounds.center[0], bounds.center[1], bounds.center[2]];
  origin[axisIndex(axis)] = roundMm(offsetMm);
  const sign = flipped ? -1 : 1;
  const normal: [number, number, number] =
    axis === "x" ? [sign, 0, 0] : axis === "y" ? [0, sign, 0] : [0, 0, sign];
  return { origin_mm: origin, normal };
}

/** Compute the camera pose looking straight at the cut face from the clipped (`-normal`) side. */
export function computeLookAtSectionPose(
  view: Pick<SceneView, "inspectionPose" | "engine">,
  nodeId: string,
  plane: SectionPlaneLocal,
  bounds: LocalBoundsMm,
): Pose | null {
  const info = view.inspectionPose(nodeId);
  if (!info) return null;
  const target = localCadPointToWorld(info.pose, plane.origin_mm);
  const normalWorld = localCadNormalToWorld(info.pose, plane.normal);
  if (!normalWorld) return null;

  // Stand on the clipped (-normal) side looking into the retained (+normal) half-space so the cut face is unobstructed.
  const eyeDir = normalWorld.clone().negate().normalize();
  const refUp = Math.abs(eyeDir.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
  const up = refUp.clone().addScaledVector(eyeDir, -refUp.dot(eyeDir));
  if (up.lengthSq() <= 1e-8) {
    up.set(1, 0, 0).addScaledVector(eyeDir, -eyeDir.x);
  }
  up.normalize();

  const spanX = bounds.max[0] - bounds.min[0];
  const spanY = bounds.max[1] - bounds.min[1];
  const spanZ = bounds.max[2] - bounds.min[2];
  const maxExtent = Math.max(spanX, spanY, spanZ, 20);
  const camera = view.engine.camera;
  const distanceM = fitDistanceMm(maxExtent * 1.4, camera.fov, camera.aspect) / 1000;

  return {
    position: target.clone().addScaledVector(eyeDir, distanceM),
    target,
    up,
  };
}

export type SectionSummaryKind =
  | "idle"
  | "dragging"
  | "pending"
  | "ready"
  | "empty_true"
  | "empty_touch"
  | "empty_filtered"
  | "error";

export type SectionContourSummary = {
  readonly kind: SectionSummaryKind;
  readonly closedCount: number;
  readonly outerCount: number;
  readonly holeCount: number;
  readonly openCount: number;
  readonly areaValid: boolean;
  readonly materialAreaMm2: number | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
};

/** Classify an S-03 `SectionContourState` for UI display; never carries stale contours or area across failures. */
export function summarizeSectionContours(state: SectionContourState | null): SectionContourSummary {
  const empty: SectionContourSummary = {
    kind: "idle",
    closedCount: 0,
    outerCount: 0,
    holeCount: 0,
    openCount: 0,
    areaValid: false,
    materialAreaMm2: null,
    errorCode: null,
    errorMessage: null,
  };
  if (!state || !state.active || state.phase === "closed" || state.phase === "idle") return empty;
  if (state.phase === "dragging") return { ...empty, kind: "dragging" };
  if (state.phase === "debouncing" || state.phase === "pending") return { ...empty, kind: "pending" };
  if (state.phase === "empty") return { ...empty, kind: "empty_true" };
  if (state.phase === "contact_only") return { ...empty, kind: "empty_touch" };
  if (state.phase === "filtered_empty") return { ...empty, kind: "empty_filtered" };
  if (state.phase !== "ready") {
    return {
      ...empty,
      kind: "error",
      errorCode: state.error_code ?? state.phase,
      errorMessage: state.message,
    };
  }

  let closedCount = 0;
  let outerCount = 0;
  let holeCount = 0;
  let openCount = 0;
  for (const contour of state.contours) {
    if (contour.closed) {
      closedCount += 1;
      if (contour.role === "hole") holeCount += 1;
      else outerCount += 1;
    } else {
      openCount += 1;
    }
  }
  const areaValid = state.area_valid === true && state.material_area !== null && Number.isFinite(state.material_area);
  return {
    kind: "ready",
    closedCount,
    outerCount,
    holeCount,
    openCount,
    areaValid,
    materialAreaMm2: areaValid ? state.material_area : null,
    errorCode: null,
    errorMessage: null,
  };
}

/** Whether a keyboard event originates from a text/number input, select, code editor, or modal dialog. */
export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  const el = target as Element | null;
  if (!el || typeof el.closest !== "function") return false;
  return Boolean(
    el.closest(
      'input:not([type="range"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]), textarea, select, [contenteditable]:not([contenteditable=false]), .cm-editor, [role=dialog]',
    ),
  );
}

export type SectionKeyEventLike = {
  readonly key: string;
  readonly defaultPrevented: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly repeat?: boolean;
  readonly target: EventTarget | null;
  preventDefault(): void;
  stopImmediatePropagation(): void;
};

export type SectionKeyContext = {
  readonly active: boolean;
  readonly otherClickToolActive: boolean;
  readonly isDragging: () => boolean;
  readonly cancelDrag: () => boolean;
  readonly closeSectionFromEsc: () => boolean;
  readonly selectAxis: (axis: SectionAxis) => void;
  readonly toggleFlip: () => void;
};

/**
 * Pure keyboard dispatcher for section shortcuts (X/Y/Z, F, Esc).
 *
 * Designed for direct use both standalone and inside M-04's unified
 * `tools.registerSection({ pointerId, cancelDrag, onKeyDown })`:
 * - Editable inputs, code editors, and dialogs consume keys first.
 * - While dragging, Esc cancels the active drag (returning true) and never closes
 *   the section or exits measurement.
 * - When idle and no other click tool is active, Esc closes section mode.
 * - X/Y/Z and F ignore Ctrl/Meta/Alt modifiers so Ctrl/Cmd+Z undo is unaffected.
 */
export function handleSectionKeyDown(event: SectionKeyEventLike, ctx: SectionKeyContext): boolean {
  if (!ctx.active || event.defaultPrevented) return false;
  if (isEditableKeyboardTarget(event.target)) return false;

  if (event.key === "Escape") {
    if (ctx.isDragging()) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return ctx.cancelDrag();
    }
    if (ctx.otherClickToolActive) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    return ctx.closeSectionFromEsc();
  }

  if (ctx.isDragging()) return false;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;

  const lower = event.key.toLowerCase();
  if (lower === "x" || lower === "y" || lower === "z") {
    event.preventDefault();
    ctx.selectAxis(lower);
    return true;
  }
  if (lower === "f") {
    event.preventDefault();
    ctx.toggleFlip();
    return true;
  }
  return false;
}

/** Registration contract matching M-04's `tools.registerSection({ pointerId, cancelDrag, onKeyDown })`. */
export type SectionToolRegistration = {
  readonly pointerId: () => number | null;
  readonly cancelDrag: () => boolean;
  readonly onKeyDown: (event: SectionKeyEventLike) => boolean;
};

export type CommittedSectionSnapshot = {
  readonly nodeId: string;
  readonly axis: SectionAxis;
  readonly flipped: boolean;
  readonly offsetMm: number;
  readonly plane: SectionPlaneLocal;
};

export type SectionTargetOption = {
  readonly nodeId: string;
  readonly label: string;
};

function selectableSolidNodes(view: SceneView | null): SectionTargetOption[] {
  if (!view) return [];
  return view.nodes
    .filter((node: SceneNode) => !isSurfaceNode(node.node_id))
    .map((node: SceneNode) => ({
      nodeId: node.node_id,
      label: node.display_name || node.definition_id || node.node_id,
    }));
}

export type UseSectionToolResult = {
  readonly active: boolean;
  readonly targets: readonly SectionTargetOption[];
  readonly targetNodeId: string | null;
  readonly axis: SectionAxis;
  readonly flipped: boolean;
  readonly offsetMm: number;
  readonly bounds: LocalBoundsMm | null;
  readonly range: { readonly min: number; readonly max: number; readonly center: number } | null;
  readonly plane: SectionPlaneLocal | null;
  readonly hideFrame: boolean;
  readonly contourState: SectionContourState | null;
  readonly summary: SectionContourSummary;
  readonly draggingPointerIdRef: RefObject<number | null>;
  readonly cancelHandleRef: RefObject<(() => boolean) | null>;
  readonly registration: SectionToolRegistration;
  readonly toggle: () => void;
  readonly close: () => void;
  readonly selectTarget: (nodeId: string) => void;
  readonly selectAxis: (axis: SectionAxis, debounce?: boolean) => void;
  readonly toggleFlip: (debounce?: boolean) => void;
  readonly setHideFrame: (hidden: boolean) => void;
  readonly centerPlane: () => void;
  readonly resetSection: () => void;
  readonly lookAtPlane: () => void;
  readonly previewOffset: (offsetMm: number) => void;
  readonly commitOffset: (offsetMm: number) => void;
  readonly scheduleOffset: (offsetMm: number) => void;
  readonly stepOffset: (deltaMm: number) => void;
  readonly startSliderDrag: () => void;
  readonly changeSliderOffset: (nextOffsetMm: number) => void;
  readonly endSliderDrag: () => void;
  readonly cancelSliderDrag: () => boolean;
  readonly onHandleDragStateChange: (pointerId: number | null) => void;
  readonly onHandleDragCancel: () => void;
};

const SLIDER_DRAG_POINTER_SENTINEL = -1;

/**
 * Stateful controller hook powering `SectionPanel`, `SectionHandle`, and `App.tsx`.
 *
 * Key invariants verified with zjc & zxr:
 * - Always records `lastCommitted` immediately when issuing `commit()` or `scheduleCommit()`
 *   (not waiting for network reply) so cancelling a drag after an unsettled <120 ms nudge
 *   restores the exact same plane that the controller re-queries.
 * - Cancel order is fixed: `view.setSectionClip(lastCommitted)` FIRST, then `sectionContours.cancelDrag()`,
 *   and if the controller falls back to `idle` (e.g. binding changed mid-drag), immediately `commit()`.
 * - Leaving code mode, switching notebooks, or losing the target node cleanly calls `clearSectionClip()`.
 */
export function useSectionTool(
  viewRef: RefObject<SceneView | null>,
  options: {
    readonly enabled: boolean;
    readonly sceneVersion: number;
    readonly notebookPath: string | null;
    readonly preferredNodeId: string | null;
    readonly otherClickToolActive: boolean;
  },
): UseSectionToolResult {
  const { enabled, sceneVersion, notebookPath, preferredNodeId, otherClickToolActive } = options;

  const [active, setActive] = useState(false);
  const [targetNodeId, setTargetNodeId] = useState<string | null>(null);
  const [axis, setAxis] = useState<SectionAxis>("z");
  const [flipped, setFlipped] = useState(false);
  const [offsetMm, setOffsetMm] = useState(0);
  const [bounds, setBounds] = useState<LocalBoundsMm | null>(null);
  const [hideFrame, setHideFrame] = useState(false);
  const [contourState, setContourState] = useState<SectionContourState | null>(null);
  const [targets, setTargets] = useState<SectionTargetOption[]>([]);

  const draggingPointerIdRef = useRef<number | null>(null);
  const sliderDraggingRef = useRef(false);
  const cancelHandleRef = useRef<(() => boolean) | null>(null);
  const lastCommittedRef = useRef<CommittedSectionSnapshot | null>(null);
  const activeRef = useRef(active);
  const stateRef = useRef({ targetNodeId, axis, flipped, offsetMm, bounds });

  useEffect(() => {
    activeRef.current = active;
    stateRef.current = { targetNodeId, axis, flipped, offsetMm, bounds };
  }, [active, targetNodeId, axis, flipped, offsetMm, bounds]);

  useEffect(() => {
    setTargets(selectableSolidNodes(viewRef.current));
  }, [viewRef, sceneVersion]);

  const range = useMemo(() => (bounds ? axisSliderRangeMm(bounds, axis) : null), [bounds, axis]);
  const plane = useMemo(
    () => (bounds ? planeForAxisOffset(bounds, axis, offsetMm, flipped) : null),
    [bounds, axis, offsetMm, flipped],
  );
  const summary = useMemo(() => summarizeSectionContours(contourState), [contourState]);

  const applyClipOnly = useCallback(
    (nodeId: string, nextPlane: SectionPlaneLocal) => {
      const view = viewRef.current;
      if (!view) return;
      view.setSectionClip({
        nodeId,
        localOriginMm: nextPlane.origin_mm,
        localNormal: nextPlane.normal,
      });
    },
    [viewRef],
  );

  const applyAndCommit = useCallback(
    (
      snapshot: CommittedSectionSnapshot,
      mode: "immediate" | "debounced",
    ) => {
      const view = viewRef.current;
      if (!view) return;
      lastCommittedRef.current = snapshot;
      applyClipOnly(snapshot.nodeId, snapshot.plane);
      if (mode === "debounced") {
        view.sectionContours?.scheduleCommit({
          debounceMs: SECTION_DEBOUNCE_MS,
          sampling: DEFAULT_SECTION_SAMPLING,
        });
      } else {
        void view.sectionContours?.commit(DEFAULT_SECTION_SAMPLING);
      }
    },
    [viewRef, applyClipOnly],
  );

  const restoreLastCommitted = useCallback(() => {
    const view = viewRef.current;
    const saved = lastCommittedRef.current;
    if (!view || !saved) return;
    stateRef.current = { ...stateRef.current, targetNodeId: saved.nodeId, axis: saved.axis, flipped: saved.flipped, offsetMm: saved.offsetMm };
    setTargetNodeId(saved.nodeId);
    setAxis(saved.axis);
    setFlipped(saved.flipped);
    setOffsetMm(saved.offsetMm);
    // Fixed order (zxr): restore the S-02 visual clip BEFORE calling sectionContours.cancelDrag().
    applyClipOnly(saved.nodeId, saved.plane);
    const restored = view.sectionContours?.cancelDrag();
    // If binding changed mid-drag and the controller fell back to idle, re-commit so clip & contours never desync.
    if (restored?.phase === "idle") {
      void view.sectionContours?.commit(DEFAULT_SECTION_SAMPLING);
    }
  }, [viewRef, applyClipOnly]);

  const close = useCallback(() => {
    activeRef.current = false;
    cancelHandleRef.current?.();
    sliderDraggingRef.current = false;
    draggingPointerIdRef.current = null;
    lastCommittedRef.current = null;
    setActive(false);
    setHideFrame(false);
    setContourState(null);
    viewRef.current?.clearSectionClip();
  }, [viewRef]);

  const openOnTarget = useCallback(
    (nodeId: string, nextAxis: SectionAxis = "z", nextFlipped = false, nextHideFrame = false) => {
      const view = viewRef.current;
      if (!view) return;
      const nextBounds = computeNodeLocalBoundsMm(view.nodeObject(nodeId), nodeId);
      if (!nextBounds) return;
      const nextRange = axisSliderRangeMm(nextBounds, nextAxis);
      const nextPlane = planeForAxisOffset(nextBounds, nextAxis, nextRange.center, nextFlipped);
      activeRef.current = true;
      stateRef.current = { targetNodeId: nodeId, axis: nextAxis, flipped: nextFlipped, offsetMm: nextRange.center, bounds: nextBounds };
      setTargetNodeId(nodeId);
      setBounds(nextBounds);
      setAxis(nextAxis);
      setFlipped(nextFlipped);
      setOffsetMm(nextRange.center);
      setHideFrame(nextHideFrame);
      setActive(true);
      applyAndCommit(
        { nodeId, axis: nextAxis, flipped: nextFlipped, offsetMm: nextRange.center, plane: nextPlane },
        "immediate",
      );
    },
    [viewRef, applyAndCommit],
  );

  const toggle = useCallback(() => {
    if (activeRef.current) {
      close();
      return;
    }
    const list = selectableSolidNodes(viewRef.current);
    if (!list.length) return;
    const chosen =
      (preferredNodeId && list.some((item) => item.nodeId === preferredNodeId) ? preferredNodeId : null) ??
      list[0].nodeId;
    openOnTarget(chosen, "z", false, false);
  }, [close, openOnTarget, preferredNodeId, viewRef]);

  const selectTarget = useCallback(
    (nodeId: string) => {
      if (!activeRef.current) return;
      openOnTarget(nodeId, stateRef.current.axis, false, hideFrame);
    },
    [openOnTarget, hideFrame],
  );

  const selectAxis = useCallback(
    (nextAxis: SectionAxis, debounce = false) => {
      const cur = stateRef.current;
      if (!activeRef.current || !cur.targetNodeId || !cur.bounds) return;
      const nextRange = axisSliderRangeMm(cur.bounds, nextAxis);
      const nextPlane = planeForAxisOffset(cur.bounds, nextAxis, nextRange.center, cur.flipped);
      stateRef.current = { ...cur, axis: nextAxis, offsetMm: nextRange.center };
      setAxis(nextAxis);
      setOffsetMm(nextRange.center);
      applyAndCommit(
        { nodeId: cur.targetNodeId, axis: nextAxis, flipped: cur.flipped, offsetMm: nextRange.center, plane: nextPlane },
        debounce ? "debounced" : "immediate",
      );
    },
    [applyAndCommit],
  );

  const toggleFlip = useCallback(
    (debounce = false) => {
      const cur = stateRef.current;
      if (!activeRef.current || !cur.targetNodeId || !cur.bounds) return;
      const nextFlipped = !cur.flipped;
      const nextPlane = planeForAxisOffset(cur.bounds, cur.axis, cur.offsetMm, nextFlipped);
      stateRef.current = { ...cur, flipped: nextFlipped };
      setFlipped(nextFlipped);
      applyAndCommit(
        { nodeId: cur.targetNodeId, axis: cur.axis, flipped: nextFlipped, offsetMm: cur.offsetMm, plane: nextPlane },
        debounce ? "debounced" : "immediate",
      );
    },
    [applyAndCommit],
  );

  const centerPlane = useCallback(() => {
    const cur = stateRef.current;
    if (!activeRef.current || !cur.targetNodeId || !cur.bounds) return;
    const nextRange = axisSliderRangeMm(cur.bounds, cur.axis);
    const nextPlane = planeForAxisOffset(cur.bounds, cur.axis, nextRange.center, cur.flipped);
    stateRef.current = { ...cur, offsetMm: nextRange.center };
    setOffsetMm(nextRange.center);
    applyAndCommit(
      { nodeId: cur.targetNodeId, axis: cur.axis, flipped: cur.flipped, offsetMm: nextRange.center, plane: nextPlane },
      "immediate",
    );
  }, [applyAndCommit]);

  const resetSection = useCallback(() => {
    const cur = stateRef.current;
    if (!activeRef.current || !cur.targetNodeId) return;
    openOnTarget(cur.targetNodeId, "z", false, false);
  }, [openOnTarget]);

  const lookAtPlane = useCallback(() => {
    const view = viewRef.current;
    const cur = stateRef.current;
    if (!view || !activeRef.current || !cur.targetNodeId || !cur.bounds) return;
    const currentPlane = planeForAxisOffset(cur.bounds, cur.axis, cur.offsetMm, cur.flipped);
    const pose = computeLookAtSectionPose(view, cur.targetNodeId, currentPlane, cur.bounds);
    if (pose) void view.rig.animateTo(pose, SECTION_LOOK_AT_MS);
  }, [viewRef]);

  const previewOffset = useCallback(
    (nextOffset: number) => {
      const cur = stateRef.current;
      if (!activeRef.current || !cur.targetNodeId || !cur.bounds || !Number.isFinite(nextOffset)) return;
      const rounded = roundMm(nextOffset);
      const nextPlane = planeForAxisOffset(cur.bounds, cur.axis, rounded, cur.flipped);
      stateRef.current = { ...cur, offsetMm: rounded };
      setOffsetMm(rounded);
      applyClipOnly(cur.targetNodeId, nextPlane);
    },
    [applyClipOnly],
  );

  const commitOffset = useCallback(
    (nextOffset: number) => {
      const cur = stateRef.current;
      if (!activeRef.current || !cur.targetNodeId || !cur.bounds || !Number.isFinite(nextOffset)) return;
      const rounded = roundMm(nextOffset);
      const nextPlane = planeForAxisOffset(cur.bounds, cur.axis, rounded, cur.flipped);
      stateRef.current = { ...cur, offsetMm: rounded };
      setOffsetMm(rounded);
      applyAndCommit(
        { nodeId: cur.targetNodeId, axis: cur.axis, flipped: cur.flipped, offsetMm: rounded, plane: nextPlane },
        "immediate",
      );
    },
    [applyAndCommit],
  );

  const scheduleOffset = useCallback(
    (nextOffset: number) => {
      const cur = stateRef.current;
      if (!activeRef.current || !cur.targetNodeId || !cur.bounds || !Number.isFinite(nextOffset)) return;
      const rounded = roundMm(nextOffset);
      const nextPlane = planeForAxisOffset(cur.bounds, cur.axis, rounded, cur.flipped);
      stateRef.current = { ...cur, offsetMm: rounded };
      setOffsetMm(rounded);
      applyAndCommit(
        { nodeId: cur.targetNodeId, axis: cur.axis, flipped: cur.flipped, offsetMm: rounded, plane: nextPlane },
        "debounced",
      );
    },
    [applyAndCommit],
  );

  const stepOffset = useCallback(
    (deltaMm: number) => {
      const cur = stateRef.current;
      if (!activeRef.current || !cur.targetNodeId || !cur.bounds || !Number.isFinite(deltaMm)) return;
      const r = axisSliderRangeMm(cur.bounds, cur.axis);
      const next = Math.max(r.min, Math.min(r.max, roundMm(cur.offsetMm + deltaMm)));
      scheduleOffset(next);
    },
    [scheduleOffset],
  );

  const startSliderDrag = useCallback(() => {
    sliderDraggingRef.current = true;
    draggingPointerIdRef.current = SLIDER_DRAG_POINTER_SENTINEL;
  }, []);

  const changeSliderOffset = useCallback(
    (nextOffsetMm: number) => {
      if (sliderDraggingRef.current) {
        previewOffset(nextOffsetMm);
      } else {
        scheduleOffset(nextOffsetMm);
      }
    },
    [previewOffset, scheduleOffset],
  );

  const endSliderDrag = useCallback(() => {
    if (!sliderDraggingRef.current) return;
    sliderDraggingRef.current = false;
    if (draggingPointerIdRef.current === SLIDER_DRAG_POINTER_SENTINEL) {
      draggingPointerIdRef.current = null;
    }
    commitOffset(stateRef.current.offsetMm);
  }, [commitOffset]);

  const cancelSliderDrag = useCallback((): boolean => {
    if (!sliderDraggingRef.current) return false;
    sliderDraggingRef.current = false;
    if (draggingPointerIdRef.current === SLIDER_DRAG_POINTER_SENTINEL) {
      draggingPointerIdRef.current = null;
    }
    restoreLastCommitted();
    return true;
  }, [restoreLastCommitted]);

  // Window blur cancels an active slider drag through the exact same rollback path as Esc / pointercancel.
  useEffect(() => {
    if (!active) return;
    const onBlur = () => {
      cancelSliderDrag();
    };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [active, cancelSliderDrag]);

  const onHandleDragStateChange = useCallback((pointerId: number | null) => {
    draggingPointerIdRef.current = pointerId;
  }, []);

  const onHandleDragCancel = useCallback(() => {
    restoreLastCommitted();
  }, [restoreLastCommitted]);

  const cancelDrag = useCallback((): boolean => {
    if (cancelHandleRef.current?.()) return true;
    return cancelSliderDrag();
  }, [cancelSliderDrag]);

  const closeSectionFromEsc = useCallback((): boolean => {
    if (!activeRef.current) return false;
    close();
    return true;
  }, [close]);

  // Subscribe to formal contour state from SectionQueries and auto-commit once when a fresh binding becomes ready.
  const autoCommittedBindingRef = useRef<string | null>(null);
  useEffect(() => {
    const view = viewRef.current;
    const queries = view?.sectionContours;
    if (!queries) {
      setContourState(null);
      return;
    }
    const handleState = (next: SectionContourState) => {
      setContourState(next);
      const b = next.binding;
      const bindingKey = b
        ? `${b.server_instance_id}:${b.activation_epoch}:${b.kernel_epoch}:${b.binding_id}`
        : null;
      if (!bindingKey) {
        autoCommittedBindingRef.current = null;
        return;
      }
      if (
        activeRef.current &&
        draggingPointerIdRef.current === null &&
        autoCommittedBindingRef.current !== bindingKey &&
        (next.phase === "idle" || (next.phase === "query_error" && next.error_code === "not_ready"))
      ) {
        autoCommittedBindingRef.current = bindingKey;
        void queries.commit(DEFAULT_SECTION_SAMPLING);
      }
    };
    handleState(queries.state);
    return queries.subscribe(handleState);
  }, [viewRef, sceneVersion]);

  // Sync when an external action (e.g. clearScene or JSON import reset) clears the S-02 clip.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    return view.onSectionClipChanged((clip) => {
      if (clip === null && activeRef.current) {
        sliderDraggingRef.current = false;
        draggingPointerIdRef.current = null;
        lastCommittedRef.current = null;
        setActive(false);
        setHideFrame(false);
      }
    });
  }, [viewRef, sceneVersion]);

  // Leaving code mode must close section clipping so no orphan clip remains without UI.
  useEffect(() => {
    if (!enabled && activeRef.current) {
      close();
    }
  }, [enabled, close]);

  // Switching notebooks closes any active section cleanly.
  const prevNotebookRef = useRef(notebookPath);
  useEffect(() => {
    if (prevNotebookRef.current !== notebookPath) {
      prevNotebookRef.current = notebookPath;
      if (activeRef.current) close();
    }
  }, [notebookPath, close]);

  // On scene reload: close if target disappeared; otherwise refresh local bounds and ensure clip/contours stay consistent.
  useEffect(() => {
    if (!activeRef.current) return;
    const view = viewRef.current;
    const currentId = stateRef.current.targetNodeId;
    if (!view || !currentId) {
      close();
      return;
    }
    const stillPresent = view.nodes.some((node) => node.node_id === currentId && !isSurfaceNode(node.node_id));
    if (!stillPresent) {
      close();
      return;
    }
    const refreshed = computeNodeLocalBoundsMm(view.nodeObject(currentId), currentId);
    if (!refreshed) {
      close();
      return;
    }
    setBounds(refreshed);
    // Reload cleared the S-02 clip in BRepRenderer.loadPreview -> close cleanly rather than leaving an orphan panel.
    if (!view.getSectionClip()) {
      close();
    }
  }, [sceneVersion, viewRef, close]);

  const registration = useMemo<SectionToolRegistration>(
    () => ({
      pointerId: () => draggingPointerIdRef.current,
      cancelDrag,
      onKeyDown: (event) =>
        handleSectionKeyDown(event, {
          active: activeRef.current,
          otherClickToolActive,
          isDragging: () => draggingPointerIdRef.current !== null,
          cancelDrag,
          closeSectionFromEsc,
          selectAxis: (nextAxis) => selectAxis(nextAxis, true),
          toggleFlip: () => toggleFlip(true),
        }),
    }),
    [cancelDrag, closeSectionFromEsc, otherClickToolActive, selectAxis, toggleFlip],
  );

  return {
    active,
    targets,
    targetNodeId,
    axis,
    flipped,
    offsetMm,
    bounds,
    range,
    plane,
    hideFrame,
    contourState,
    summary,
    draggingPointerIdRef,
    cancelHandleRef,
    registration,
    toggle,
    close,
    selectTarget,
    selectAxis,
    toggleFlip,
    setHideFrame,
    centerPlane,
    resetSection,
    lookAtPlane,
    previewOffset,
    commitOffset,
    scheduleOffset,
    stepOffset,
    startSliderDrag,
    changeSliderOffset,
    endSliderDrag,
    cancelSliderDrag,
    onHandleDragStateChange,
    onHandleDragCancel,
  };
}

export type SectionPanelProps = {
  readonly controller: UseSectionToolResult;
};

/** Interactive section plane control card mounted in the top-left code-mode inspection row. */
export function SectionPanel({ controller }: SectionPanelProps) {
  const {
    active,
    targets,
    targetNodeId,
    axis,
    flipped,
    offsetMm,
    bounds,
    range,
    plane,
    hideFrame,
    summary,
    close,
    selectTarget,
    selectAxis,
    toggleFlip,
    setHideFrame,
    centerPlane,
    resetSection,
    lookAtPlane,
    commitOffset,
    stepOffset,
    startSliderDrag,
    changeSliderOffset,
    endSliderDrag,
    cancelSliderDrag,
  } = controller;

  const [draftNumber, setDraftNumber] = useState(() => offsetMm.toFixed(2));
  const [editingNumber, setEditingNumber] = useState(false);
  const editingNumberRef = useRef(false);
  const [shiftHeld, setShiftHeld] = useState(false);
  const sliderBoxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!active) return;
    const onShift = (event: KeyboardEvent) => {
      if (event.key === "Shift") setShiftHeld(event.type === "keydown");
    };
    const onBlur = () => setShiftHeld(false);
    window.addEventListener("keydown", onShift);
    window.addEventListener("keyup", onShift);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onShift);
      window.removeEventListener("keyup", onShift);
      window.removeEventListener("blur", onBlur);
    };
  }, [active]);

  // Non-passive wheel listener on the slider/number strip: 1 mm per step, 0.1 mm with Shift (~120 ms coalesced).
  useEffect(() => {
    const el = sliderBoxRef.current;
    if (!active || !el) return;
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY === 0) return;
      event.preventDefault();
      event.stopPropagation();
      const step = event.shiftKey ? 0.1 : 1;
      const dir = event.deltaY < 0 ? 1 : -1;
      stepOffset(dir * step);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [active, stepOffset]);

  if (!active || !targetNodeId || !bounds || !range || !plane) return null;

  const sliderClamped = Math.max(range.min, Math.min(range.max, offsetMm));
  const normalTag = `${flipped ? "-" : "+"}${axis.toUpperCase()}`;

  const commitDraftNumber = () => {
    if (!editingNumberRef.current) return;
    editingNumberRef.current = false;
    setEditingNumber(false);
    const parsed = Number(draftNumber.trim());
    if (Number.isFinite(parsed)) {
      commitOffset(parsed);
    } else {
      setDraftNumber(offsetMm.toFixed(2));
    }
  };

  return (
      <section
        aria-label={t("Section plane")}
        data-testid="section-panel"
        className={cn(CARD, "mt-1 grid w-72 gap-2 p-2.5 text-xs")}
      >
        <div className="flex items-center justify-between gap-2 border-b border-border pb-1.5">
          <span className="flex items-center gap-1.5 font-semibold uppercase tracking-[0.08em]">
            <Scissors className="size-3.5" />
            {t("Section")}
            <span className="font-mono text-[10px] text-muted-foreground" data-testid="section-normal-badge">
              {normalTag}
            </span>
          </span>
          <Button
            size="icon"
            variant="ghost"
            className="size-6"
            aria-label={t("Close section")}
            title={t("Close section (Esc)")}
            onClick={close}
          >
            <X className="size-3.5" />
          </Button>
        </div>

        <label className="grid gap-1">
          <span className="text-[11px] text-muted-foreground">{t("Target instance")}</span>
          <select
            aria-label={t("Target instance")}
            data-testid="section-target-select"
            className="h-7 rounded border border-input bg-background px-1.5 text-xs"
            value={targetNodeId}
            onChange={(event) => selectTarget(event.target.value)}
          >
            {targets.map((item) => (
              <option key={item.nodeId} value={item.nodeId}>
                {item.label}
              </option>
            ))}
          </select>
        </label>

        <div className="flex items-center gap-1">
          {AXES.map((candidate) => (
            <Button
              key={candidate}
              size="sm"
              variant={axis === candidate ? "default" : "outline"}
              className="h-7 flex-1 font-mono text-xs"
              data-testid={`section-axis-${candidate}`}
              onClick={() => selectAxis(candidate, false)}
            >
              {candidate.toUpperCase()}
            </Button>
          ))}
          <Button
            size="sm"
            variant="outline"
            className="h-7 gap-1 px-2 text-xs"
            data-testid="section-flip-btn"
            title={t("Flip retained side (F)")}
            onClick={() => toggleFlip(false)}
          >
            <FlipHorizontal2 className="size-3.5" />
            {t("Flip")}
          </Button>
        </div>

        <div ref={sliderBoxRef} className="grid gap-1.5" data-testid="section-position-control">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-muted-foreground">
              {t("Position ({{min}} to {{max}} mm)", {
                min: range.min.toFixed(1),
                max: range.max.toFixed(1),
              })}
            </span>
            <div className="flex items-center gap-1">
              <input
                type="number"
                step={shiftHeld ? "0.1" : "1"}
                aria-label={t("Plane position (mm)")}
                data-testid="section-offset-input"
                className="h-6 w-20 rounded border border-input bg-background px-1.5 text-right font-mono text-xs tabular-nums"
                value={editingNumber ? draftNumber : offsetMm.toFixed(2)}
                onFocus={() => {
                  editingNumberRef.current = true;
                  setDraftNumber(offsetMm.toFixed(2));
                  setEditingNumber(true);
                }}
                onChange={(event) => setDraftNumber(event.target.value)}
                onBlur={commitDraftNumber}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    commitDraftNumber();
                    (event.currentTarget as HTMLInputElement).blur();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    editingNumberRef.current = false;
                    setEditingNumber(false);
                    setDraftNumber(offsetMm.toFixed(2));
                    (event.currentTarget as HTMLInputElement).blur();
                  }
                }}
              />
              <span className="font-mono text-[11px] text-muted-foreground">mm</span>
            </div>
          </div>

          <input
            type="range"
            aria-label={t("Section plane slider")}
            data-testid="section-offset-slider"
            className="w-full accent-primary"
            min={range.min}
            max={range.max}
            step={shiftHeld ? 0.01 : 0.1}
            value={sliderClamped}
            onPointerDown={startSliderDrag}
            onChange={(event) => {
              const next = Number(event.target.value);
              if (Number.isFinite(next)) changeSliderOffset(next);
            }}
            onPointerUp={endSliderDrag}
            onPointerCancel={() => {
              cancelSliderDrag();
            }}
          />
          <p className="text-[10px] text-muted-foreground">
            {t("Wheel: 1 mm (Shift: 0.1 mm) · Shift+drag: 1/10 precision")}
          </p>
        </div>

        <div className="grid grid-cols-3 gap-1">
          <Button
            size="sm"
            variant="outline"
            className="h-7 gap-1 px-1.5 text-[11px]"
            data-testid="section-center-btn"
            onClick={centerPlane}
          >
            <Target className="size-3" />
            {t("Center")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="h-7 gap-1 px-1.5 text-[11px]"
            data-testid="section-look-at-btn"
            onClick={lookAtPlane}
          >
            <Crosshair className="size-3" />
            {t("Look at")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="h-7 gap-1 px-1.5 text-[11px]"
            data-testid="section-reset-btn"
            onClick={resetSection}
          >
            <RotateCcw className="size-3" />
            {t("Reset")}
          </Button>
        </div>

        <button
          type="button"
          data-testid="section-hide-frame-btn"
          aria-pressed={hideFrame}
          className="flex items-center justify-between rounded border border-border px-2 py-1 text-[11px] hover:bg-accent"
          onClick={() => setHideFrame(!hideFrame)}
        >
          <span className="flex items-center gap-1.5">
            {hideFrame ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
            {t("Hide helper frame")}
          </span>
          <span className="font-mono text-[10px] text-muted-foreground">
            {hideFrame ? t("Hidden") : t("Shown")}
          </span>
        </button>

        <div
          className="grid gap-1 rounded border border-border bg-muted/40 p-2 text-[11px]"
          data-testid="section-summary"
          data-summary-kind={summary.kind}
          aria-live="polite"
        >
          {summary.kind === "ready" && (
            <>
              <div className="flex items-center justify-between font-medium">
                <span>{t("Exact section")}</span>
                <span className="font-mono tabular-nums" data-testid="section-loop-counts">
                  {t("{{outer}} outer · {{hole}} inner", { outer: summary.outerCount, hole: summary.holeCount })}
                </span>
              </div>
              {summary.openCount > 0 && (
                <div className="text-muted-foreground" data-testid="section-open-count">
                  {t("Open curves: {{count}}", { count: summary.openCount })}
                </div>
              )}
              {summary.areaValid && summary.materialAreaMm2 !== null ? (
                <div className="flex items-center justify-between" data-testid="section-area-row">
                  <span className="text-muted-foreground">{t("Section area")}</span>
                  <span className="font-mono font-semibold tabular-nums">
                    {summary.materialAreaMm2.toFixed(2)} mm²
                  </span>
                </div>
              ) : (
                <div className="text-muted-foreground" data-testid="section-area-unavailable">
                  {t("Area unavailable (open contour)")}
                </div>
              )}
            </>
          )}
          {summary.kind === "empty_true" && (
            <div className="text-muted-foreground" data-testid="section-empty-true">
              {t("Empty section (plane outside solid)")}
            </div>
          )}
          {summary.kind === "empty_touch" && (
            <div className="text-muted-foreground" data-testid="section-empty-touch">
              {t("Tangent contact only (no cut contour)")}
            </div>
          )}
          {summary.kind === "empty_filtered" && (
            <div className="text-muted-foreground" data-testid="section-empty-filtered">
              {t("Contours filtered out")}
            </div>
          )}
          {summary.kind === "dragging" && (
            <div className="text-muted-foreground">{t("Dragging plane (release to compute contours)")}</div>
          )}
          {summary.kind === "pending" && (
            <div className="text-muted-foreground">{t("Computing exact contours…")}</div>
          )}
          {summary.kind === "error" && (
            <div className="text-fail" data-testid="section-error">
              {t("Section query failed: {{reason}}", {
                reason: summary.errorMessage ?? summary.errorCode ?? "unknown",
              })}
            </div>
          )}
          {summary.kind === "idle" && (
            <div className="text-muted-foreground">{t("Section ready")}</div>
          )}
        </div>
      </section>
  );
}
