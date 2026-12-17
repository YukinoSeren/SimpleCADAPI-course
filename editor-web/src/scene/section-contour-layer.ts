// Exact section contour overlay layer anchored to the target part instance (S-03).
//
// Responsibilities:
// - Render validated exact contours from `SectionContourState` inside a dedicated `SceneLayerHost`
//   layer (`section-contour`) anchored by `{ nodeId }`, so explode steps and resets move the
//   contours in the same frame without issuing any new kernel query.
// - Draw closed contours (distinguishing `material` outer loops from `hole` inner loops) and open
//   contours WITHOUT fabricating closure segments or area.
// - Keep contours on `OVERLAY_LAYER` outside `modelRoot` with `userData.pickable = false` so they
//   never participate in scene picking, never darken under GTAO, and enter canvas captures cleanly.
// - Use WebGPU node wide lines (`scene/fat-lines.ts`) with `edgeDepthBias` to avoid z-fighting on
//   the clipped section face.
// - Publish a deeply frozen `PresentedSectionContourState` strictly inside `onFramePresented`,
//   verifying `layer.visible && holder.visible` so unrendered replies or unanchored/hidden holders
//   are never reported as drawn to IA-06.

import * as THREE from 'three';

import type { SectionContour, SectionStatus } from '../lib/inspection-contracts';
import type {
  SectionContourController,
  SectionContourPhase,
  SectionContourState,
  SectionErrorCode,
  SectionQuerySource,
} from '../lib/section';
import { cadPointToGltf } from './cad-three';
import { LineMaterial, LineSegments2, LineSegmentsGeometry } from './fat-lines';
import { layerHostFor, type LayerViewLike, type SceneLayer } from './layers/layer-host';
import { frameIdentity, sameFrame, type FrameIdentity, type PresentedFrame } from './presented-frame';
import { OVERLAY_LAYER, type SectionClipState } from './renderer';

export const SECTION_CONTOUR_LAYER_NAME = 'section-contour';
const CONTOUR_ITEM_KEY = 'active-section-contours';

/** Default high-contrast contour colours (readable on both dark and light viewport themes). */
export const DEFAULT_CONTOUR_PALETTE = Object.freeze({
  material: '#ff8a2b',
  hole: '#22d3ee',
  open: '#facc15',
});

export type SectionContourPalette = {
  readonly material: string;
  readonly hole: string;
  readonly open: string;
};

export type SectionContourLayerOptions = {
  readonly palette?: Partial<SectionContourPalette>;
  readonly materialLineWidth?: number;
  readonly holeLineWidth?: number;
  readonly openLineWidth?: number;
  /** Depth pull toward camera (metres) to prevent z-fighting with the clipped section face. */
  readonly edgeDepthBias?: number;
};

/** Minimal viewer surface required by `SectionContourLayer` (`SceneView` satisfies it directly). */
export interface SectionContourViewLike extends LayerViewLike {
  readonly engine: LayerViewLike['engine'] & {
    readonly presentedFrame: PresentedFrame | null;
    onFramePresented(listener: (frame: PresentedFrame) => void): () => void;
    requestFrame(): void;
    getSectionClip?(): SectionClipState | null;
    onSectionClipChanged?(listener: (state: SectionClipState | null) => void): () => void;
  };
  getSectionClip?(): SectionClipState | null;
  onSectionClipChanged?(listener: (state: SectionClipState | null) => void): () => void;
}

/**
 * Frozen record of the section contour state actually presented in one on-screen render
 * (consumed by IA-06 alongside E-05 `PresentedFrame`).
 */
export type PresentedSectionContourState = {
  readonly frame: FrameIdentity;
  readonly active: boolean;
  readonly source: SectionQuerySource;
  readonly phase: SectionContourPhase;
  /**
   * True only when this frame genuinely presented the settled visual outcome:
   * - `ready`: `layer.visible && holder.visible && contour_count > 0`
   * - `empty` or `closed`: layer has no leftover contour items (`layer.size === 0`)
   * - intermediate/error phases (`idle`, `dragging`, `debouncing`, `pending`, classified failures,
   *   `query_error`, `protocol_error`): always `false`.
   */
  readonly drawn: boolean;
  readonly nodeId: string | null;
  readonly occurrence_key: string | null;
  readonly binding_id: string | null;
  readonly server_instance_id: string | null;
  readonly activation_epoch: number | null;
  readonly kernel_epoch: number | null;
  readonly section_session_id: string | null;
  readonly plane_revision: number;
  readonly request_id: number | null;
  /** Original `plane_revision` when `cancelDrag()` reused a prior committed snapshot, else null. */
  readonly reused_from_plane_revision: number | null;
  readonly section_status: SectionStatus | null;
  readonly contour_count: number;
  readonly closed_contour_count: number;
  readonly open_contour_count: number;
  readonly area_valid: boolean;
  readonly material_area: number | null;
  readonly raw_edge_count: number | null;
  readonly raw_vertex_count: number | null;
  readonly error_code: SectionErrorCode | null;
  readonly message: string | null;
  readonly state_version: number;
};

/**
 * Convert a single exact section contour from part-local CAD mm (`samples_3d`) into flat
 * glTF-metre line segment pairs `[x0,y0,z0, x1,y1,z1, ...]` suitable for `LineSegmentsGeometry`.
 *
 * - Closed contours (`closed === true`) automatically close the loop from the last sample back to
 *   the first sample unless the endpoints already coincide.
 * - Open contours (`closed === false`) NEVER append a closing segment.
 */
export function buildSectionContourSegments(contour: SectionContour): number[] {
  const pts = contour.samples_3d;
  if (pts.length < 2) return [];
  const gltfPoints = pts.map((p) => cadPointToGltf([p[0], p[1], p[2]]));
  const positions: number[] = [];

  for (let i = 0; i < gltfPoints.length - 1; i++) {
    const a = gltfPoints[i];
    const b = gltfPoints[i + 1];
    positions.push(a.x, a.y, a.z, b.x, b.y, b.z);
  }

  if (contour.closed && gltfPoints.length >= 3) {
    const first = gltfPoints[0];
    const last = gltfPoints[gltfPoints.length - 1];
    if (first.distanceToSquared(last) > 1e-18) {
      positions.push(last.x, last.y, last.z, first.x, first.y, first.z);
    }
  }

  return positions;
}

/**
 * Helper predicate matching IA-06's course PNG admission rules (03 §10.4 "帧提交与像素核对"):
 * - Closed section: eligible once the closed state was presented on the same frame.
 * - Active section: eligible only when `source === 'formal'`, `drawn === true`, same frame and
 *   matching `binding_id` + `server_instance_id`, and validated `ready` or `empty` (`0/0`).
 */
export function isPresentedSectionExportEligible(
  presented: PresentedSectionContourState | null,
  frame: PresentedFrame | null,
): boolean {
  if (!presented || !frame) return false;
  if (!sameFrame(presented.frame, frameIdentity(frame))) return false;
  if (!presented.active) {
    return presented.phase === 'closed' && presented.drawn;
  }
  if (presented.source !== 'formal' || !presented.drawn) return false;
  if (presented.phase !== 'ready' && presented.phase !== 'empty') return false;
  if (presented.section_status !== presented.phase) return false;
  if (presented.phase === 'empty' && (presented.raw_edge_count !== 0 || presented.raw_vertex_count !== 0)) {
    return false;
  }
  if (presented.phase === 'ready' && (presented.nodeId === null || !frame.poses.has(presented.nodeId))) {
    return false;
  }
  if (!frame.binding || frame.binding.bindingStatus !== 'ready' || !frame.binding.bindingId) return false;
  return (
    presented.binding_id === frame.binding.bindingId &&
    presented.server_instance_id === frame.binding.session.serverInstanceId &&
    presented.activation_epoch === frame.binding.session.activationEpoch &&
    presented.kernel_epoch === frame.binding.session.kernelEpoch
  );
}

const DEFAULT_CLOSED_STATE: SectionContourState = Object.freeze({
  active: false,
  phase: 'closed',
  source: 'injected',
  binding: null,
  target: null,
  section_session_id: null,
  plane: null,
  plane_revision: 0,
  request_id: null,
  reused_from_plane_revision: null,
  section_status: null,
  contours: Object.freeze([]),
  area_valid: false,
  material_area: null,
  raw_edge_count: null,
  raw_vertex_count: null,
  error_code: null,
  message: null,
  state_version: 0,
});

function buildContourGroup(
  contours: readonly SectionContour[],
  palette: SectionContourPalette,
  widths: { material: number; hole: number; open: number },
  edgeDepthBias: number,
  resolution: { width: number; height: number },
): { group: THREE.Group; closedCount: number; openCount: number; segmentCount: number } {
  const group = new THREE.Group();
  group.name = 'section-contour-group';
  group.userData.pickable = false;

  const materialPositions: number[] = [];
  const holePositions: number[] = [];
  const openPositions: number[] = [];
  let closedCount = 0;
  let openCount = 0;

  for (const contour of contours) {
    const segs = buildSectionContourSegments(contour);
    if (segs.length === 0) continue;
    if (contour.closed) {
      closedCount += 1;
      if (contour.role === 'hole') {
        holePositions.push(...segs);
      } else {
        materialPositions.push(...segs);
      }
    } else {
      openCount += 1;
      openPositions.push(...segs);
    }
  }

  const addKind = (
    positions: number[],
    kind: 'material' | 'hole' | 'open',
    color: string,
    linewidth: number,
    closed: boolean,
  ): void => {
    if (positions.length === 0) return;
    const geometry = new LineSegmentsGeometry();
    geometry.setPositions(positions);
    const material = new LineMaterial({
      color,
      linewidth,
      worldUnits: false,
      depthTest: true,
      depthWrite: false,
      edgeDepthBias,
    });
    material.resolution.set(Math.max(resolution.width, 1), Math.max(resolution.height, 1));
    const lines = new LineSegments2(geometry, material);
    lines.name = `section-contour-${kind}`;
    lines.layers.set(OVERLAY_LAYER);
    lines.renderOrder = 12;
    lines.userData.pickable = false;
    lines.userData.contourKind = kind;
    lines.userData.closed = closed;
    group.add(lines);
  };

  addKind(materialPositions, 'material', palette.material, widths.material, true);
  addKind(holePositions, 'hole', palette.hole, widths.hole, true);
  addKind(openPositions, 'open', palette.open, widths.open, false);

  const segmentCount = (materialPositions.length + holePositions.length + openPositions.length) / 6;
  return { group, closedCount, openCount, segmentCount };
}

/**
 * Manages the `section-contour` overlay layer in `SceneLayerHost`, keeping contours anchored to
 * the target instance and publishing a frozen `PresentedSectionContourState` after each on-screen
 * frame submission.
 */
export class SectionContourLayer {
  readonly layer: SceneLayer;

  private readonly view: SectionContourViewLike;
  private readonly palette: SectionContourPalette;
  private readonly widths: { material: number; hole: number; open: number };
  private readonly edgeDepthBias: number;

  private appliedState: SectionContourState = DEFAULT_CLOSED_STATE;
  private appliedCounts = { total: 0, closed: 0, open: 0 };
  private latestPresented: PresentedSectionContourState | null = null;
  private readonly presentedListeners = new Set<(record: PresentedSectionContourState) => void>();
  private unbindFramePresented: (() => void) | null = null;
  private unbindController: (() => void) | null = null;
  private unbindClipSync: (() => void) | null = null;
  private disposed = false;

  constructor(view: SectionContourViewLike, options: SectionContourLayerOptions = {}) {
    this.view = view;
    this.palette = Object.freeze({
      material: options.palette?.material ?? DEFAULT_CONTOUR_PALETTE.material,
      hole: options.palette?.hole ?? DEFAULT_CONTOUR_PALETTE.hole,
      open: options.palette?.open ?? DEFAULT_CONTOUR_PALETTE.open,
    });
    this.widths = {
      material: options.materialLineWidth ?? 3.2,
      hole: options.holeLineWidth ?? 2.8,
      open: options.openLineWidth ?? 2.8,
    };
    this.edgeDepthBias = options.edgeDepthBias ?? 0.0008;
    this.layer = layerHostFor(view).layer(SECTION_CONTOUR_LAYER_NAME);
    this.unbindFramePresented = view.engine.onFramePresented((frame) => {
      this.recordPresentedFrame(frame);
    });
  }

  /** The latest state applied to the scene graph (may NOT have been rendered on screen yet). */
  get state(): SectionContourState {
    return this.appliedState;
  }

  /** The frozen contour state actually presented in the latest on-screen render, or null before any frame. */
  get presentedState(): PresentedSectionContourState | null {
    return this.latestPresented;
  }

  /** Subscribe to presented contour records emitted after each on-screen render submission. */
  onPresented(listener: (record: PresentedSectionContourState) => void): () => void {
    this.presentedListeners.add(listener);
    return () => {
      this.presentedListeners.delete(listener);
    };
  }

  /** Toggle layer visibility (when hidden, `presentedState.drawn` becomes `false` for `ready` contours). */
  get visible(): boolean {
    return this.layer.visible;
  }

  set visible(value: boolean) {
    if (this.disposed) return;
    this.layer.visible = value;
    this.view.engine.requestFrame();
  }

  /** Read-only access to the active S-02 section clip on the attached view, if available. */
  readSectionClip(): SectionClipState | null {
    return this.view.getSectionClip?.() ?? this.view.engine.getSectionClip?.() ?? null;
  }

  /**
   * Bind a `SectionContourController` to this layer so every state transition updates the overlay
   * automatically. Optionally also subscribe to S-02 `onSectionClipChanged` (read-only) so pose
   * updates stay no-op while local plane changes or `clearSectionClip()` propagate cleanly.
   */
  bindController(
    controller: SectionContourController,
    options?: {
      readonly syncWithSectionClip?: boolean;
      /** Resolve a real E-02c `occurrence_key` for `nodeId` (e.g. from E-04 `nodeOccurrence`). */
      readonly resolveOccurrenceKey?: (nodeId: string) => string | null;
    },
  ): () => void {
    this.unbindController?.();
    this.unbindClipSync?.();
    this.unbindClipSync = null;

    this.applyState(controller.getState());
    this.unbindController = controller.subscribe((next) => {
      this.applyState(next);
    });

    if (options?.syncWithSectionClip) {
      const subscribeClip = this.view.onSectionClipChanged
        ? (cb: (clip: SectionClipState | null) => void) => this.view.onSectionClipChanged!(cb)
        : this.view.engine.onSectionClipChanged
          ? (cb: (clip: SectionClipState | null) => void) => this.view.engine.onSectionClipChanged!(cb)
          : null;
      if (subscribeClip) {
        this.unbindClipSync = subscribeClip((clip) => {
          const occurrenceKey = clip ? options.resolveOccurrenceKey?.(clip.nodeId) ?? undefined : undefined;
          controller.syncFromClipState(clip, { occurrenceKey });
        });
      }
    }

    return () => {
      this.unbindController?.();
      this.unbindController = null;
      this.unbindClipSync?.();
      this.unbindClipSync = null;
    };
  }

  /**
   * Apply a `SectionContourState` snapshot to the overlay scene graph and schedule a repaint.
   *
   * NOTE: Does NOT update `presentedState` synchronously; `presentedState` advances only when
   * the renderer commits the next on-screen frame (`onFramePresented`).
   */
  applyState(state: SectionContourState): void {
    if (this.disposed) return;
    this.appliedState = state;

    if (state.active && state.phase === 'ready' && state.target && state.contours.length > 0) {
      const dom = this.view.engine.domElement;
      const { group, closedCount, openCount, segmentCount } = buildContourGroup(
        state.contours,
        this.palette,
        this.widths,
        this.edgeDepthBias,
        { width: dom.clientWidth || 1, height: dom.clientHeight || 1 },
      );

      if (segmentCount > 0) {
        this.appliedCounts = {
          total: closedCount + openCount,
          closed: closedCount,
          open: openCount,
        };
        this.layer.add({
          key: CONTOUR_ITEM_KEY,
          object: group,
          anchor: { nodeId: state.target.nodeId },
        });
        this.view.engine.requestFrame();
        return;
      }
    }

    this.appliedCounts = { total: 0, closed: 0, open: 0 };
    if (this.layer.size > 0) {
      this.layer.clear();
    }
    this.view.engine.requestFrame();
  }

  /** Clear rendered contour geometry and reset applied state to closed. */
  clear(): void {
    if (this.disposed) return;
    this.applyState(DEFAULT_CLOSED_STATE);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unbindController?.();
    this.unbindController = null;
    this.unbindClipSync?.();
    this.unbindClipSync = null;
    this.unbindFramePresented?.();
    this.unbindFramePresented = null;
    this.presentedListeners.clear();
    this.latestPresented = null;
    this.layer.dispose();
  }

  private recordPresentedFrame(frame: PresentedFrame): void {
    if (this.disposed) return;
    const s = this.appliedState;
    const item = this.layer.get(CONTOUR_ITEM_KEY);

    let drawn = false;
    if (!s.active) {
      drawn = s.phase === 'closed' && this.layer.size === 0;
    } else if (s.phase === 'ready') {
      // Truly drawn only when the layer AND the anchored holder are visible (follow() hides the
      // holder whenever the target node is missing from the current scene).
      drawn =
        this.layer.visible &&
        item !== undefined &&
        item.holder.visible &&
        this.appliedCounts.total > 0;
    } else if (s.phase === 'empty') {
      drawn = this.layer.size === 0;
    }

    const record: PresentedSectionContourState = Object.freeze({
      frame: Object.freeze(frameIdentity(frame)),
      active: s.active,
      source: s.source,
      phase: s.phase,
      drawn,
      nodeId: s.target?.nodeId ?? null,
      occurrence_key: s.target?.occurrence_key ?? null,
      binding_id: s.binding?.binding_id ?? null,
      server_instance_id: s.binding?.server_instance_id ?? null,
      activation_epoch: s.binding?.activation_epoch ?? null,
      kernel_epoch: s.binding?.kernel_epoch ?? null,
      section_session_id: s.section_session_id,
      plane_revision: s.plane_revision,
      request_id: s.request_id,
      reused_from_plane_revision: s.reused_from_plane_revision,
      section_status: s.section_status,
      contour_count: this.appliedCounts.total,
      closed_contour_count: this.appliedCounts.closed,
      open_contour_count: this.appliedCounts.open,
      area_valid: s.area_valid,
      material_area: s.material_area,
      raw_edge_count: s.raw_edge_count,
      raw_vertex_count: s.raw_vertex_count,
      error_code: s.error_code,
      message: s.message,
      state_version: s.state_version,
    });

    this.latestPresented = record;
    for (const listener of [...this.presentedListeners]) {
      try {
        listener(record);
      } catch (error) {
        console.error('[section-contour-layer] a presented-state listener failed', error);
      }
    }
  }
}
