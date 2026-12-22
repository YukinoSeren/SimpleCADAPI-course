import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";

import { SceneLabel } from "@/components/scene/SceneLabel";
import { projectPoint } from "@/components/scene/project";
import { useSceneLayer } from "@/components/scene/useSceneLayer";
import type { SectionPlaneLocal } from "@/lib/section";
import { rayThrough } from "@/scene/camera-projection";
import { cadPointToGltf } from "@/scene/cad-three";
import { localCadNormalToWorld, localCadPointToWorld } from "@/scene/explode-pose";
import { layerHostFor } from "@/scene/layers/layer-host";
import type { SceneView } from "@/scene/scene-view";

export type SectionAxis = "x" | "y" | "z";

export type LocalBoundsMm = {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly center: readonly [number, number, number];
};

const LAYER_NAME = "section-handle";
const HANDLE_HIT_TOLERANCE_PX = 18;
const CLICK_SUPPRESS_MS = 400;
const SHIFT_DRAG_SCALE = 0.1;

function axisIndex(axis: SectionAxis): 0 | 1 | 2 {
  return axis === "x" ? 0 : axis === "y" ? 1 : 2;
}

/** Orthogonal in-plane basis vectors (u, v) in part-local CAD coordinates for an axis normal. */
function planeLocalBasis(normal: readonly [number, number, number]): {
  u: THREE.Vector3;
  v: THREE.Vector3;
  n: THREE.Vector3;
} {
  const n = new THREE.Vector3(normal[0], normal[1], normal[2]).normalize();
  const ref = Math.abs(n.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0);
  const u = new THREE.Vector3().crossVectors(ref, n).normalize();
  const v = new THREE.Vector3().crossVectors(n, u).normalize();
  return { u, v, n };
}

/** Compute half-extents of the section helper frame and arrow length (mm) from target local bounds. */
export function sectionHandleDimensionsMm(bounds: LocalBoundsMm, normal: readonly [number, number, number]): {
  halfU: number;
  halfV: number;
  arrowLength: number;
} {
  const { u, v } = planeLocalBasis(normal);
  const dx = Math.max(bounds.max[0] - bounds.min[0], 0);
  const dy = Math.max(bounds.max[1] - bounds.min[1], 0);
  const dz = Math.max(bounds.max[2] - bounds.min[2], 0);
  const spanU = Math.abs(u.x) * dx + Math.abs(u.y) * dy + Math.abs(u.z) * dz;
  const spanV = Math.abs(v.x) * dx + Math.abs(v.y) * dy + Math.abs(v.z) * dz;
  const maxSpan = Math.max(dx, dy, dz, 10);
  return {
    halfU: Math.max(spanU * 0.62, 12),
    halfV: Math.max(spanV * 0.62, 12),
    arrowLength: Math.min(Math.max(maxSpan * 0.45, 16), 80),
  };
}

/** Part-local CAD mm tip point of the section drag arrow. */
export function sectionArrowTipLocalMm(
  plane: SectionPlaneLocal,
  bounds: LocalBoundsMm,
): [number, number, number] {
  const { arrowLength } = sectionHandleDimensionsMm(bounds, plane.normal);
  const { n } = planeLocalBasis(plane.normal);
  return [
    plane.origin_mm[0] + n.x * arrowLength,
    plane.origin_mm[1] + n.y * arrowLength,
    plane.origin_mm[2] + n.z * arrowLength,
  ];
}

/**
 * Closest scalar position `s` along an infinite line `base + s * axis` (unit `axis`, metres)
 * to a camera `ray`. Returns `null` when the ray is nearly parallel to the axis so callers can
 * fall back cleanly to screen-projected axis drag without jumping.
 */
export function projectRayOntoAxisM(
  ray: THREE.Ray,
  baseWorld: THREE.Vector3,
  axisWorld: THREE.Vector3,
): number | null {
  const d = ray.direction;
  const b = d.dot(axisWorld);
  const denom = 1 - b * b;
  if (!Number.isFinite(denom) || denom < 1e-3) return null;
  const w = ray.origin.clone().sub(baseWorld);
  const dDotW = d.dot(w);
  const aDotW = axisWorld.dot(w);
  const s = (aDotW - b * dDotW) / denom;
  return Number.isFinite(s) ? s : null;
}

/** Distance in CSS pixels from `(px, py)` to the 2D segment `[a, b]`. */
function pointToSegmentDistancePx(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const vx = bx - ax;
  const vy = by - ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 1e-6) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / lenSq));
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

export type HandleGeometrySnapshot = {
  readonly originWorld: THREE.Vector3;
  readonly tipWorld: THREE.Vector3;
  readonly axisWorld: THREE.Vector3;
  readonly currentOffsetMm: number;
  readonly minMm: number;
  readonly maxMm: number;
  /** Sign (+1 or -1) converting world movement along `axisWorld` to signed axis coordinate change. */
  readonly axisSign: 1 | -1;
};

export type HandlePointerEventLike = {
  readonly pointerId: number;
  readonly button: number;
  readonly buttons: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly shiftKey: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
};

export type HandleWheelEventLike = {
  readonly clientX: number;
  readonly clientY: number;
  readonly deltaY: number;
  readonly shiftKey: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
};

export type HandleClickEventLike = {
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
};

export type SectionHandleControllerCallbacks = {
  readonly isEnabled: () => boolean;
  readonly getSnapshot: () => HandleGeometrySnapshot | null;
  readonly getCanvasRect: () => { left: number; top: number; width: number; height: number };
  readonly projectWorldToScreen: (world: THREE.Vector3) => { x: number; y: number; visible: boolean } | null;
  readonly rayFromClient: (clientX: number, clientY: number) => THREE.Ray | null;
  readonly setControlsEnabled: (enabled: boolean) => void;
  readonly setPointerCapture: (pointerId: number) => void;
  readonly releasePointerCapture: (pointerId: number) => void;
  readonly blurActiveInput?: () => void;
  readonly onHoverChange?: (hovering: boolean) => void;
  readonly onDragStateChange: (pointerId: number | null) => void;
  readonly onDragMove: (offsetMm: number) => void;
  readonly onDragCommit: (offsetMm: number) => void;
  readonly onDragCancel: () => void;
  readonly onWheelStep: (deltaMm: number) => void;
  readonly now?: () => number;
};

type ActiveDragState = {
  readonly pointerId: number;
  readonly baseWorld: THREE.Vector3;
  readonly axisWorld: THREE.Vector3;
  readonly axisSign: 1 | -1;
  readonly minMm: number;
  readonly maxMm: number;
  readonly screenAxisX: number;
  readonly screenAxisY: number;
  readonly mmPerScreenPx: number;
  lastAxisScalarM: number | null;
  lastClientX: number;
  lastClientY: number;
  currentOffsetMm: number;
};

/**
 * Pure pointer / wheel / cancel state machine for the 3D section drag handle.
 *
 * Designed so every capture-phase interaction — Shift 1/10 fine sensitivity,
 * wheel 1 / 0.1 mm nudges, and unified Esc / blur / pointercancel cancellation
 * including < 4 CSS px movement without leaking pointerup or synthetic click —
 * can be exercised directly in unit tests as well as the live canvas.
 */
export class SectionHandleInteraction {
  private active: ActiveDragState | null = null;
  private readonly cancelledPointers = new Set<number>();
  private suppressClickUntil = 0;
  private hovering = false;

  constructor(private readonly cb: SectionHandleControllerCallbacks) {}

  get activePointerId(): number | null {
    return this.active ? this.active.pointerId : null;
  }

  private clock(): number {
    return this.cb.now ? this.cb.now() : performance.now();
  }

  private setHover(next: boolean): void {
    if (this.hovering === next) return;
    this.hovering = next;
    this.cb.onHoverChange?.(next);
  }

  hitTest(clientX: number, clientY: number): HandleGeometrySnapshot | null {
    if (!this.cb.isEnabled()) return null;
    const snap = this.cb.getSnapshot();
    if (!snap) return null;
    const rect = this.cb.getCanvasRect();
    if (!(rect.width > 0) || !(rect.height > 0)) return null;
    const a = this.cb.projectWorldToScreen(snap.originWorld);
    const b = this.cb.projectWorldToScreen(snap.tipWorld);
    if (!a || !b || (!a.visible && !b.visible)) return null;
    const localX = clientX - rect.left;
    const localY = clientY - rect.top;
    const dist = pointToSegmentDistancePx(localX, localY, a.x, a.y, b.x, b.y);
    return dist <= HANDLE_HIT_TOLERANCE_PX ? snap : null;
  }

  onPointerDown(event: HandlePointerEventLike): boolean {
    // A new press with the same pointerId proves any previously cancelled press has ended
    // (even if the prior pointerup occurred outside the canvas or was intercepted by M-04).
    this.cancelledPointers.delete(event.pointerId);
    this.suppressClickUntil = 0;
    if (event.button !== 0 || this.active) return false;
    const hit = this.hitTest(event.clientX, event.clientY);
    if (!hit) return false;

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    // Ensure a focused numeric input commits/blurs before reading the starting offset,
    // and does not swallow Esc while dragging the 3D handle.
    this.cb.blurActiveInput?.();

    const snap = this.cb.getSnapshot();
    if (!snap) return false;

    const a = this.cb.projectWorldToScreen(snap.originWorld);
    const b = this.cb.projectWorldToScreen(snap.tipWorld);
    const sdx = a && b ? b.x - a.x : 0;
    const sdy = a && b ? b.y - a.y : -1;
    const screenLen = Math.hypot(sdx, sdy);
    const arrowLenMm = snap.originWorld.distanceTo(snap.tipWorld) * 1000;
    const screenAxisX = screenLen > 1e-3 ? sdx / screenLen : 0;
    const screenAxisY = screenLen > 1e-3 ? sdy / screenLen : -1;
    const mmPerScreenPx = screenLen > 2 ? arrowLenMm / screenLen : 0.25;

    const ray = this.cb.rayFromClient(event.clientX, event.clientY);
    const initialScalar = ray ? projectRayOntoAxisM(ray, snap.originWorld, snap.axisWorld) : null;

    this.active = {
      pointerId: event.pointerId,
      baseWorld: snap.originWorld.clone(),
      axisWorld: snap.axisWorld.clone().normalize(),
      axisSign: snap.axisSign,
      minMm: snap.minMm,
      maxMm: snap.maxMm,
      screenAxisX,
      screenAxisY,
      mmPerScreenPx,
      lastAxisScalarM: initialScalar,
      lastClientX: event.clientX,
      lastClientY: event.clientY,
      currentOffsetMm: snap.currentOffsetMm,
    };
    this.cb.setControlsEnabled(false);
    this.cb.setPointerCapture(event.pointerId);
    this.setHover(true);
    this.cb.onDragStateChange(event.pointerId);
    return true;
  }

  onPointerMove(event: HandlePointerEventLike): boolean {
    // No button held means the pointer has already been released outside the canvas or intercepted.
    if (event.buttons === 0) {
      this.cancelledPointers.delete(event.pointerId);
    }
    if (this.cancelledPointers.has(event.pointerId)) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      return true;
    }
    if (!this.active) {
      this.setHover(this.hitTest(event.clientX, event.clientY) !== null);
      return false;
    }
    if (event.pointerId !== this.active.pointerId) return false;

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    const drag = this.active;
    const ray = this.cb.rayFromClient(event.clientX, event.clientY);
    const nextScalar = ray ? projectRayOntoAxisM(ray, drag.baseWorld, drag.axisWorld) : null;

    let deltaAlongNormalMm: number;
    if (nextScalar !== null && drag.lastAxisScalarM !== null) {
      deltaAlongNormalMm = (nextScalar - drag.lastAxisScalarM) * 1000;
    } else {
      const dx = event.clientX - drag.lastClientX;
      const dy = event.clientY - drag.lastClientY;
      deltaAlongNormalMm = (dx * drag.screenAxisX + dy * drag.screenAxisY) * drag.mmPerScreenPx;
    }
    drag.lastAxisScalarM = nextScalar;
    drag.lastClientX = event.clientX;
    drag.lastClientY = event.clientY;

    const scaledDelta = (event.shiftKey ? deltaAlongNormalMm * SHIFT_DRAG_SCALE : deltaAlongNormalMm) * drag.axisSign;
    if (!Number.isFinite(scaledDelta) || scaledDelta === 0) return true;

    const nextOffset = Math.max(drag.minMm, Math.min(drag.maxMm, drag.currentOffsetMm + scaledDelta));
    if (nextOffset !== drag.currentOffsetMm) {
      drag.currentOffsetMm = nextOffset;
      this.cb.onDragMove(nextOffset);
    }
    return true;
  }

  onPointerUp(event: HandlePointerEventLike): boolean {
    if (this.cancelledPointers.has(event.pointerId)) {
      this.cancelledPointers.delete(event.pointerId);
      this.suppressClickUntil = this.clock() + CLICK_SUPPRESS_MS;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      return true;
    }
    if (!this.active || event.pointerId !== this.active.pointerId) return false;

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    const finalOffset = this.active.currentOffsetMm;
    const pointerId = this.active.pointerId;
    this.active = null;
    this.suppressClickUntil = this.clock() + CLICK_SUPPRESS_MS;
    this.cb.releasePointerCapture(pointerId);
    this.cb.setControlsEnabled(true);
    this.cb.onDragStateChange(null);
    this.cb.onDragCommit(finalOffset);
    return true;
  }

  onPointerCancel(event: HandlePointerEventLike): boolean {
    if (this.cancelledPointers.has(event.pointerId)) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      return true;
    }
    if (!this.active || event.pointerId !== this.active.pointerId) return false;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    return this.cancelDrag();
  }

  /**
   * Unified cancellation path shared by Esc, window blur, and pointercancel.
   * Restores controls, marks the pointer cancelled so any trailing pointerup or
   * synthetic click (even with < 4 CSS px movement) is swallowed, and notifies caller.
   */
  cancelDrag(): boolean {
    if (!this.active) return false;
    const pointerId = this.active.pointerId;
    this.active = null;
    this.cancelledPointers.add(pointerId);
    this.suppressClickUntil = this.clock() + CLICK_SUPPRESS_MS;
    this.cb.releasePointerCapture(pointerId);
    this.cb.setControlsEnabled(true);
    this.setHover(false);
    this.cb.onDragStateChange(null);
    this.cb.onDragCancel();
    return true;
  }

  /** Clear stale cancelled-pointer tracking when a cancelled pointer is released outside the canvas. */
  clearCancelledPointer(pointerId: number): void {
    this.cancelledPointers.delete(pointerId);
  }

  onClick(event: HandleClickEventLike): boolean {
    if (this.active !== null || this.cancelledPointers.size > 0 || this.clock() <= this.suppressClickUntil) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (this.active === null && this.cancelledPointers.size === 0) {
        this.suppressClickUntil = 0;
      }
      return true;
    }
    return false;
  }

  onWheel(event: HandleWheelEventLike): boolean {
    if (this.active || event.deltaY === 0) return false;
    const snap = this.hitTest(event.clientX, event.clientY);
    if (!snap) return false;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    const step = event.shiftKey ? 0.1 : 1;
    const direction = event.deltaY < 0 ? 1 : -1;
    this.cb.onWheelStep(direction * step);
    return true;
  }

  dispose(): void {
    if (this.active) {
      const pointerId = this.active.pointerId;
      this.active = null;
      this.cb.releasePointerCapture(pointerId);
      this.cb.setControlsEnabled(true);
      this.cb.onDragStateChange(null);
    }
    this.cancelledPointers.clear();
    this.suppressClickUntil = 0;
    this.setHover(false);
  }
}

type HandleGizmoVisual = {
  readonly root: THREE.Group;
  readonly fillMaterial: THREE.MeshBasicMaterial;
  readonly outlineMaterial: THREE.LineBasicMaterial;
  readonly arrowMaterial: THREE.MeshBasicMaterial;
};

/**
 * Build the translucent helper frame + directional arrow centered at local origin `[0, 0, 0]`.
 * Translating `root.position` moves the entire gizmo during continuous drag with zero geometry
 * or material reallocations so 60 Hz drag frame times stay flat.
 */
function buildSectionHandleObject(
  normal: readonly [number, number, number],
  bounds: LocalBoundsMm,
): HandleGizmoVisual {
  const root = new THREE.Group();
  root.name = "section-handle-gizmo";
  root.userData.pickable = false;

  const { u, v, n } = planeLocalBasis(normal);
  const { halfU, halfV, arrowLength } = sectionHandleDimensionsMm(bounds, normal);

  const corner = (su: number, sv: number): THREE.Vector3 => {
    const p = u.clone().multiplyScalar(su * halfU).addScaledVector(v, sv * halfV);
    return cadPointToGltf([p.x, p.y, p.z]);
  };
  const c0 = corner(-1, -1);
  const c1 = corner(1, -1);
  const c2 = corner(1, 1);
  const c3 = corner(-1, 1);

  const fillMaterial = new THREE.MeshBasicMaterial({
    color: "#0ea5e9",
    transparent: true,
    opacity: 0.1,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const fillGeo = new THREE.BufferGeometry().setFromPoints([c0, c1, c2, c0, c2, c3]);
  const fillMesh = new THREE.Mesh(fillGeo, fillMaterial);
  fillMesh.userData.pickable = false;
  root.add(fillMesh);

  const outlineMaterial = new THREE.LineBasicMaterial({
    color: "#0ea5e9",
    transparent: true,
    opacity: 0.9,
  });
  const outlineGeo = new THREE.BufferGeometry().setFromPoints([c0, c1, c2, c3, c0]);
  const outline = new THREE.Line(outlineGeo, outlineMaterial);
  outline.userData.pickable = false;
  root.add(outline);

  const arrowMaterial = new THREE.MeshBasicMaterial({
    color: "#0284c7",
    depthTest: false,
    depthWrite: false,
  });
  const tipGltf = cadPointToGltf([n.x * arrowLength, n.y * arrowLength, n.z * arrowLength]);
  const totalLenM = tipGltf.length();
  if (totalLenM > 1e-6) {
    const unitDir = tipGltf.clone().divideScalar(totalLenM);
    const headLenM = Math.min(Math.max(totalLenM * 0.28, 0.0035), 0.012);
    const shaftLenM = Math.max(totalLenM - headLenM, 0.002);
    const shaftRadiusM = Math.min(Math.max(totalLenM * 0.032, 0.0005), 0.0018);
    const headRadiusM = shaftRadiusM * 2.8;

    const arrowGroup = new THREE.Group();
    arrowGroup.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), unitDir);
    arrowGroup.userData.pickable = false;

    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(shaftRadiusM, shaftRadiusM, shaftLenM, 12), arrowMaterial);
    shaft.position.y = shaftLenM / 2;
    shaft.userData.pickable = false;
    arrowGroup.add(shaft);

    const head = new THREE.Mesh(new THREE.ConeGeometry(headRadiusM, headLenM, 16), arrowMaterial);
    head.position.y = shaftLenM + headLenM / 2;
    head.userData.pickable = false;
    arrowGroup.add(head);

    root.add(arrowGroup);
  }

  return { root, fillMaterial, outlineMaterial, arrowMaterial };
}

export type SectionHandleProps = {
  readonly view: SceneView;
  readonly nodeId: string;
  readonly axis: SectionAxis;
  readonly flipped: boolean;
  readonly offsetMm: number;
  readonly plane: SectionPlaneLocal;
  readonly bounds: LocalBoundsMm;
  readonly range: { readonly min: number; readonly max: number };
  readonly hidden: boolean;
  readonly cancelHandleRef: { current: (() => boolean) | null };
  readonly onDragStateChange: (pointerId: number | null) => void;
  readonly onDragMove: (offsetMm: number) => void;
  readonly onDragCommit: (offsetMm: number) => void;
  readonly onDragCancel: () => void;
  readonly onWheelStep: (deltaMm: number) => void;
};

/**
 * Interactive 3D section plane frame, retained-side directional arrow, and following coordinate label.
 * Anchored to `{ nodeId }` via `SceneLayerHost` so explode steps and resets move the gizmo in lockstep.
 */
export function SectionHandle({
  view,
  nodeId,
  axis,
  flipped,
  offsetMm,
  plane,
  bounds,
  range,
  hidden,
  cancelHandleRef,
  onDragStateChange,
  onDragMove,
  onDragCommit,
  onDragCancel,
  onWheelStep,
}: SectionHandleProps) {
  const layer = useSceneLayer(view, LAYER_NAME);
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const visualRef = useRef<HandleGizmoVisual | null>(null);

  const latestRef = useRef({
    nodeId,
    axis,
    flipped,
    offsetMm,
    plane,
    bounds,
    range,
    hidden,
    onDragStateChange,
    onDragMove,
    onDragCommit,
    onDragCancel,
    onWheelStep,
  });
  useEffect(() => {
    latestRef.current = {
      nodeId,
      axis,
      flipped,
      offsetMm,
      plane,
      bounds,
      range,
      hidden,
      onDragStateChange,
      onDragMove,
      onDragCommit,
      onDragCancel,
      onWheelStep,
    };
  });

  // Rebuild gizmo geometry only when target, orientation, bounds, or visibility change (never per drag frame).
  useEffect(() => {
    if (!layer) return;
    layer.clear();
    visualRef.current = null;
    if (!hidden) {
      const visual = buildSectionHandleObject(plane.normal, bounds);
      visual.root.position.copy(cadPointToGltf([plane.origin_mm[0], plane.origin_mm[1], plane.origin_mm[2]]));
      visualRef.current = visual;
      layer.add({ key: "gizmo", object: visual.root, anchor: { nodeId } });
    } else {
      setHovered(false);
      view.engine.domElement.style.cursor = "";
    }
    layerHostFor(view).sync(true);
    view.engine.invalidate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layer, view, nodeId, axis, flipped, bounds, hidden]);

  // Translate existing gizmo in place during drag for zero allocations per frame.
  useEffect(() => {
    const visual = visualRef.current;
    if (!visual || hidden) return;
    visual.root.position.copy(cadPointToGltf([plane.origin_mm[0], plane.origin_mm[1], plane.origin_mm[2]]));
    layerHostFor(view).sync(true);
    view.engine.invalidate();
  }, [view, plane, hidden]);

  // Update hover / active tint in place without rebuilding geometry.
  useEffect(() => {
    const visual = visualRef.current;
    if (!visual || hidden) return;
    const frameColor = dragging ? "#f97316" : hovered ? "#fb923c" : "#0ea5e9";
    const arrowColor = dragging ? "#ea580c" : hovered ? "#f97316" : "#0284c7";
    visual.fillMaterial.color.set(frameColor);
    visual.fillMaterial.opacity = dragging ? 0.16 : 0.1;
    visual.outlineMaterial.color.set(frameColor);
    visual.arrowMaterial.color.set(arrowColor);
    view.engine.invalidate();
  }, [view, hovered, dragging, hidden]);

  // Attach capture-phase pointer, wheel, blur, and pointercancel handlers on the viewport canvas.
  useEffect(() => {
    const dom = view.engine.domElement;
    const tempRaycaster = new THREE.Raycaster();
    const tempNdc = new THREE.Vector2();

    const interaction = new SectionHandleInteraction({
      isEnabled: () => !latestRef.current.hidden,
      getSnapshot: () => {
        const cur = latestRef.current;
        const info = view.inspectionPose(cur.nodeId);
        if (!info) return null;
        const liveClip = view.getSectionClip();
        const useLive = liveClip !== null && liveClip.nodeId === cur.nodeId;
        const livePlane: SectionPlaneLocal = useLive
          ? { origin_mm: liveClip.localOriginMm, normal: liveClip.localNormal }
          : cur.plane;
        const liveOffsetMm = useLive ? liveClip.localOriginMm[axisIndex(cur.axis)] : cur.offsetMm;
        const originWorld = localCadPointToWorld(info.pose, livePlane.origin_mm);
        const tipLocal = sectionArrowTipLocalMm(livePlane, cur.bounds);
        const tipWorld = localCadPointToWorld(info.pose, tipLocal);
        const axisWorld = localCadNormalToWorld(info.pose, livePlane.normal);
        if (!axisWorld) return null;
        return {
          originWorld,
          tipWorld,
          axisWorld,
          currentOffsetMm: liveOffsetMm,
          minMm: cur.range.min,
          maxMm: cur.range.max,
          axisSign: cur.flipped ? -1 : 1,
        };
      },
      getCanvasRect: () => dom.getBoundingClientRect(),
      projectWorldToScreen: (world) =>
        projectPoint(world, view.engine.camera, dom.clientWidth, dom.clientHeight, 8),
      rayFromClient: (clientX, clientY) => {
        const rect = dom.getBoundingClientRect();
        if (!(rect.width > 0) || !(rect.height > 0)) return null;
        tempNdc.set(
          ((clientX - rect.left) / rect.width) * 2 - 1,
          -((clientY - rect.top) / rect.height) * 2 + 1,
        );
        rayThrough(tempRaycaster, tempNdc, view.engine.camera);
        return tempRaycaster.ray.clone();
      },
      setControlsEnabled: (enabled) => {
        view.engine.controls.enabled = enabled;
      },
      setPointerCapture: (pointerId) => {
        try {
          dom.setPointerCapture(pointerId);
        } catch {
          // Synthetic events in tests may not have an active browser pointer to capture.
        }
      },
      releasePointerCapture: (pointerId) => {
        try {
          if (dom.hasPointerCapture?.(pointerId)) dom.releasePointerCapture(pointerId);
        } catch {
          // Ignore when pointer capture was already released.
        }
      },
      blurActiveInput: () => {
        const activeEl = document.activeElement;
        if (activeEl instanceof HTMLElement && activeEl !== dom) {
          activeEl.blur();
        }
      },
      onHoverChange: (next) => {
        setHovered(next);
        dom.style.cursor = next ? "grab" : "";
      },
      onDragStateChange: (pointerId) => {
        const active = pointerId !== null;
        setDragging(active);
        dom.style.cursor = active ? "grabbing" : "";
        latestRef.current.onDragStateChange(pointerId);
      },
      onDragMove: (offset) => latestRef.current.onDragMove(offset),
      onDragCommit: (offset) => latestRef.current.onDragCommit(offset),
      onDragCancel: () => latestRef.current.onDragCancel(),
      onWheelStep: (delta) => latestRef.current.onWheelStep(delta),
    });

    cancelHandleRef.current = () => interaction.cancelDrag();

    const onDown = (event: PointerEvent) => {
      interaction.onPointerDown(event);
    };
    const onMove = (event: PointerEvent) => {
      interaction.onPointerMove(event);
    };
    const onUp = (event: PointerEvent) => {
      interaction.onPointerUp(event);
    };
    const onCancel = (event: PointerEvent) => {
      interaction.onPointerCancel(event);
    };
    const onClick = (event: MouseEvent) => {
      interaction.onClick(event);
    };
    const onWheel = (event: WheelEvent) => {
      interaction.onWheel(event);
    };
    const onBlur = () => {
      interaction.cancelDrag();
    };
    const onWindowRelease = (event: PointerEvent) => {
      if (event.target instanceof Node && dom.contains(event.target)) return;
      interaction.clearCancelledPointer(event.pointerId);
    };

    dom.addEventListener("pointerdown", onDown, true);
    dom.addEventListener("pointermove", onMove, true);
    dom.addEventListener("pointerup", onUp, true);
    dom.addEventListener("pointercancel", onCancel, true);
    dom.addEventListener("click", onClick, true);
    dom.addEventListener("wheel", onWheel, { capture: true, passive: false });
    window.addEventListener("blur", onBlur);
    window.addEventListener("pointerup", onWindowRelease);
    window.addEventListener("pointercancel", onWindowRelease);

    return () => {
      cancelHandleRef.current = null;
      dom.removeEventListener("pointerdown", onDown, true);
      dom.removeEventListener("pointermove", onMove, true);
      dom.removeEventListener("pointerup", onUp, true);
      dom.removeEventListener("pointercancel", onCancel, true);
      dom.removeEventListener("click", onClick, true);
      dom.removeEventListener("wheel", onWheel, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("pointerup", onWindowRelease);
      window.removeEventListener("pointercancel", onWindowRelease);
      dom.style.cursor = "";
      interaction.dispose();
    };
  }, [view, cancelHandleRef]);

  const labelText = useMemo(() => {
    const sign = flipped ? "-" : "+";
    const coord = plane.origin_mm[axisIndex(axis)];
    return `${sign}${axis.toUpperCase()} ${coord.toFixed(2)} mm`;
  }, [axis, flipped, plane]);

  if (hidden || !layer) return null;

  return (
    <div className="pointer-events-none absolute inset-0 z-[6] overflow-hidden" data-testid="section-handle-label-layer">
      <SceneLabel
        view={view}
        getPoint={() => {
          const cur = latestRef.current;
          const info = view.inspectionPose(cur.nodeId);
          if (!info) return null;
          return localCadPointToWorld(info.pose, sectionArrowTipLocalMm(cur.plane, cur.bounds));
        }}
        offset={[10, -14]}
        className="border-2 border-primary bg-popover/95 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-foreground shadow-[2px_2px_0_var(--shadow-hard)]"
      >
        <span data-testid="section-handle-coord">{labelText}</span>
      </SceneLabel>
    </div>
  );
}
