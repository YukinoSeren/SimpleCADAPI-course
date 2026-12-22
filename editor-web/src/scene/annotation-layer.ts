/** Editable 3D annotations (IA-04): the saved anchors, their same-frame visibility against the active section and
 * geometry, and the read-only snapshot IA-06 composes into the course PNG.
 *
 * An annotation is a point anchor in one part's local CAD millimetres (`occurrenceKey + localCadPointMm`) plus the
 * text and a label offset in the same local frame.  Its world position is recomputed from the presented frame's poses
 * (`H = R D F`, scene/presented-frame.ts); the stored local point never changes with an explode step or a section clip.
 *
 * Visibility is evaluated for ONE presented frame:
 * - `frame.binding` must be non-null (the viewport shows the model the page vouches for) and the node must still be
 *   the annotation's instance (`occurrenceKey`), otherwise the annotation is hidden until the next consistent frame.
 * - The anchor must survive the active section (`keepsPoint`) and must lie on the first visible model surface along the
 *   same frame camera's view ray (`nearestVisibleSurface`).  The sightline depth allowance is
 *   `ANNOTATION_SAME_DEPTH_TOLERANCE_M` (1e-6 m): a surface closer than the anchor by more than that hides the whole
 *   annotation; the anchor's own surface (difference 0 or within the allowance) stays visible.
 * - Handles, auxiliary frames and annotations themselves never occlude: S-04's query only intersects model meshes.
 *
 * The snapshot carries the frame identity (E-05), the section revision it was evaluated under, the visible annotations
 * with client CSS pixels for the anchor and label, the hidden ones with a reason, and the shared style.  IA-06 freezes
 * this snapshot together with the presented frame; nothing here captures pixels. */

import * as THREE from 'three';

import type { InspectionHit } from '../lib/inspection-contracts';
import { frameIdentity, frameLocalCadToWorld, frameWorldToClientCss, type FrameIdentity, type PresentedFrame } from './presented-frame';
import { ANNOTATION_SAME_DEPTH_TOLERANCE_M } from './section-pick';
import type { SectionClipState } from './section-clip';

export type AnnotationVec3Mm = readonly [number, number, number];

/** One editable annotation in the viewport.  Its fields match the inspection record's annotation entry, so saving
 * (IA-05) can serialise it without reshaping; `nodeId` is the live node the anchor resolves to. */
export type AnnotationItem = {
  readonly id: string;
  readonly text: string;
  readonly occurrenceKey: string;
  readonly nodeId: string;
  readonly entityId?: string;
  readonly topologyToken?: string;
  readonly localCadPointMm: AnnotationVec3Mm;
  readonly label_offset_local_mm: AnnotationVec3Mm;
  readonly poseRevision?: number;
  readonly anchor_world_mm_at_save: AnnotationVec3Mm;
};

export type AnnotationStyle = {
  readonly color: string;
  readonly textColor: string;
  readonly backgroundColor: string;
  readonly borderColor: string;
  readonly fontSizePx: number;
  readonly fontFamily: string;
  readonly lineWidthPx: number;
  readonly arrowLengthPx: number;
  readonly arrowHalfWidthPx: number;
  readonly borderRadiusPx: number;
};

/** Shared look of the viewport overlay and the IA-06 Canvas2D composition. */
export const ANNOTATION_STYLE: AnnotationStyle = Object.freeze({
  color: '#ffd23f',
  textColor: '#15130a',
  backgroundColor: 'rgba(255, 226, 122, 0.96)',
  borderColor: '#8a6d00',
  fontSizePx: 12,
  fontFamily: 'ui-sans-serif, system-ui, sans-serif',
  lineWidthPx: 1.5,
  arrowLengthPx: 8,
  arrowHalfWidthPx: 4,
  borderRadiusPx: 4,
});

/** Canvas-local CSS pixels of an annotation arrow: the leader line from the label and the arrowhead's tip at the
 * anchor.  Shared by the viewport overlay and IA-06's Canvas2D composition. */
export function annotationArrowPoints(
  item: { readonly anchorCss: readonly [number, number]; readonly labelCss: readonly [number, number] },
  style: AnnotationStyle,
): { line: readonly [number, number, number, number]; head: readonly [number, number, number, number, number, number] } {
  const [ax, ay] = item.anchorCss;
  const [lx, ly] = item.labelCss;
  const dx = ax - lx;
  const dy = ay - ly;
  const length = Math.hypot(dx, dy);
  if (!(length > 1e-6)) {
    return { line: [lx, ly, ax, ay], head: [ax, ay, ax, ay, ax, ay] };
  }
  const ux = dx / length;
  const uy = dy / length;
  const arrow = Math.min(style.arrowLengthPx, length);
  const baseX = ax - ux * arrow;
  const baseY = ay - uy * arrow;
  const half = style.arrowHalfWidthPx;
  const leftX = baseX - uy * half;
  const leftY = baseY + ux * half;
  const rightX = baseX + uy * half;
  const rightY = baseY - ux * half;
  return {
    line: [lx, ly, baseX, baseY],
    head: [ax, ay, leftX, leftY, rightX, rightY],
  };
}

export type AnnotationHideReason =
  | 'clipped'
  | 'occluded'
  | 'no-surface'
  | 'missing-node'
  | 'unavailable'
  | 'behind-camera';

export type HiddenAnnotation = {
  readonly id: string;
  readonly nodeId?: string;
  readonly occurrenceKey?: string;
  readonly reason: AnnotationHideReason;
};

export type VisibleAnnotation = {
  readonly id: string;
  readonly text: string;
  readonly occurrenceKey: string;
  readonly nodeId: string;
  readonly entityId?: string;
  readonly topologyToken?: string;
  readonly localCadPointMm: AnnotationVec3Mm;
  readonly label_offset_local_mm: AnnotationVec3Mm;
  /** World anchors (Three world metres) at this frame's poses. */
  readonly anchorWorldM: AnnotationVec3Mm;
  readonly labelWorldM: AnnotationVec3Mm;
  /** Canvas-local CSS pixels (relative to the canvas top-left). */
  readonly anchorCss: readonly [number, number];
  readonly labelCss: readonly [number, number];
  /** Client CSS pixels from the frame's viewport origin. */
  readonly anchorClientCss: readonly [number, number];
  readonly labelClientCss: readonly [number, number];
  /** Depth along the frame's view ray to the anchor and to the nearest visible surface (metres). */
  readonly anchorDepthM: number;
  readonly surfaceDepthM: number;
};

export type AnnotationSnapshot = {
  readonly frame: FrameIdentity | null;
  readonly viewport: {
    readonly originCss: readonly [number, number];
    readonly widthCss: number;
    readonly heightCss: number;
    readonly pixelRatio: number;
    readonly drawingBuffer: readonly [number, number];
  } | null;
  readonly section: { readonly nodeId: string; readonly revision: number; readonly poseRevision: number } | null;
  readonly visible: readonly VisibleAnnotation[];
  readonly hidden: readonly HiddenAnnotation[];
  readonly style: AnnotationStyle;
};

export const EMPTY_ANNOTATION_SNAPSHOT: AnnotationSnapshot = Object.freeze({
  frame: null,
  viewport: null,
  section: null,
  visible: Object.freeze([]),
  hidden: Object.freeze([]),
  style: ANNOTATION_STYLE,
});

/** What the annotation layer reads from the viewport (SceneView implements it). */
export type AnnotationLayerHost = {
  presentedFrame(): PresentedFrame | null;
  keepsPoint(nodeId: string, worldPoint: THREE.Vector3): boolean;
  nearestVisibleSurface(ray: THREE.Ray): THREE.Vector3 | null;
  getSectionClip(): Pick<SectionClipState, 'nodeId' | 'revision' | 'poseRevision'> | null;
  nodeOccurrence(nodeId: string): { readonly occurrenceKey: string; readonly definitionBindingKey: string } | null;
  onFramePresented(listener: (frame: PresentedFrame) => void): () => void;
  requestFrame(): void;
};

const FALLBACK_LABEL_OFFSET: AnnotationVec3Mm = Object.freeze([6, 6, 0]);
const tuple = (v: THREE.Vector3): AnnotationVec3Mm => Object.freeze([v.x, v.y, v.z] as const);
const finiteVec = (v: AnnotationVec3Mm): boolean => v.every((c) => Number.isFinite(c));

/** The trimmed annotation text, or null when it is empty. */
export function annotationText(raw: string): string | null {
  const text = raw.trim();
  return text.length > 0 ? text : null;
}

/** A label offset in the part's local CAD mm, chosen once at creation from the click frame's camera right/up axes. */
export function defaultLabelOffsetLocalMm(
  frame: PresentedFrame | null,
  nodeId: string,
  localCadPointMm: AnnotationVec3Mm,
  rightMetres = 0.010,
  upMetres = 0.007,
): AnnotationVec3Mm {
  if (!frame) return FALLBACK_LABEL_OFFSET;
  const h = frameLocalCadToWorld(frame, nodeId);
  if (!h) return FALLBACK_LABEL_OFFSET;
  const inverse = h.clone().invert();
  if (!Number.isFinite(inverse.determinant()) || Math.abs(inverse.determinant()) < 1e-30) return FALLBACK_LABEL_OFFSET;
  const camera = new THREE.Matrix4().fromArray(frame.camera.matrixWorld as number[]);
  const right = new THREE.Vector3().setFromMatrixColumn(camera, 0).normalize();
  const up = new THREE.Vector3().setFromMatrixColumn(camera, 1).normalize();
  const anchorWorld = new THREE.Vector3(localCadPointMm[0], localCadPointMm[1], localCadPointMm[2]).applyMatrix4(h);
  const labelWorld = anchorWorld.clone().addScaledVector(right, rightMetres).addScaledVector(up, upMetres);
  const labelLocal = labelWorld.applyMatrix4(inverse);
  const offset: AnnotationVec3Mm = [labelLocal.x - localCadPointMm[0], labelLocal.y - localCadPointMm[1], labelLocal.z - localCadPointMm[2]];
  return finiteVec(offset) ? Object.freeze(offset) : FALLBACK_LABEL_OFFSET;
}

/** An annotation from a shared hit.  Returns null for empty text.  The anchor is the hit's part-local CAD point; the
 * world point saved alongside is only the creation-time reference (worldPointM × 1000, CAD world mm). */
export function createAnnotationItem(
  hit: InspectionHit,
  id: string,
  rawText: string,
  frame: PresentedFrame | null,
): AnnotationItem | null {
  const text = annotationText(rawText);
  if (text === null) return null;
  const local: AnnotationVec3Mm = Object.freeze([hit.localCadPointMm[0], hit.localCadPointMm[1], hit.localCadPointMm[2]]);
  const labelOffset = defaultLabelOffsetLocalMm(frame, hit.nodeId, local);
  const world = hit.worldPointM;
  return Object.freeze({
    id,
    text,
    occurrenceKey: hit.occurrenceKey,
    nodeId: hit.nodeId,
    ...(hit.entityId !== null ? { entityId: hit.entityId } : {}),
    ...(hit.topologyToken !== undefined ? { topologyToken: hit.topologyToken } : {}),
    localCadPointMm: local,
    label_offset_local_mm: labelOffset,
    poseRevision: hit.poseRevision,
    anchor_world_mm_at_save: Object.freeze([world[0] * 1000, world[1] * 1000, world[2] * 1000] as const),
  });
}

/** The same annotation with edited text; null when the text is empty. */
export function withAnnotationText(item: AnnotationItem, rawText: string): AnnotationItem | null {
  const text = annotationText(rawText);
  if (text === null) return null;
  return Object.freeze({ ...item, text });
}

/** Whether a hit still names the scene, instance and binding a draft annotation was placed on. */
export function hitStillCurrent(
  hit: InspectionHit,
  view: { isHitCurrent(hit: InspectionHit): boolean; currentBindingId: string | null },
): boolean {
  return view.isHitCurrent(hit) && hit.bindingId === view.currentBindingId;
}

/** The view ray through a world point under the frame's camera (perspective or orthographic, both clip depths).
 * The origin is the point on the anchor's ray at the near clip plane; the direction is normalized and points from the
 * eye toward the anchor.  Depth differences along this ray are the same as along the camera's line of sight. */
export function frameRayThroughPoint(frame: PresentedFrame, worldPoint: THREE.Vector3): THREE.Ray | null {
  const view = new THREE.Matrix4().fromArray(frame.camera.viewMatrix as number[]);
  const projection = new THREE.Matrix4().fromArray(frame.camera.projectionMatrix as number[]);
  const viewProjection = new THREE.Matrix4().multiplyMatrices(projection, view);
  const clip = new THREE.Vector4(worldPoint.x, worldPoint.y, worldPoint.z, 1).applyMatrix4(viewProjection);
  if (!Number.isFinite(clip.x) || !Number.isFinite(clip.y) || !Number.isFinite(clip.z) || !Number.isFinite(clip.w)) return null;
  if (!(clip.w > 0)) return null;
  const ndcX = clip.x / clip.w;
  const ndcY = clip.y / clip.w;
  const ndcZ = clip.z / clip.w;
  const nearest = frame.camera.clipDepth === 'zero-to-one' ? 0 : -1;
  if (!(ndcZ >= nearest && ndcZ <= 1)) return null;

  const inverse = viewProjection.clone().invert();
  const near = new THREE.Vector4(ndcX, ndcY, nearest, 1).applyMatrix4(inverse);
  if (!Number.isFinite(near.w) || Math.abs(near.w) < 1e-12) return null;
  const origin = new THREE.Vector3(near.x / near.w, near.y / near.w, near.z / near.w);
  if (!Number.isFinite(origin.x) || !Number.isFinite(origin.y) || !Number.isFinite(origin.z)) return null;

  const direction = worldPoint.clone().sub(origin);
  if (!(direction.lengthSq() > 1e-24)) {
    const m = frame.camera.matrixWorld;
    direction.set(-m[8], -m[9], -m[10]);
  }
  if (!(direction.lengthSq() > 1e-24)) return null;
  direction.normalize();
  return new THREE.Ray(origin, direction);
}

function hiddenOf(item: AnnotationItem, reason: AnnotationHideReason): HiddenAnnotation {
  return Object.freeze({ id: item.id, nodeId: item.nodeId, occurrenceKey: item.occurrenceKey, reason });
}

/** Evaluate every annotation for one presented frame.  Pure apart from the live section/occlusion queries it reads. */
export function evaluateAnnotations(
  annotations: readonly AnnotationItem[],
  frame: PresentedFrame | null,
  host: Pick<AnnotationLayerHost, 'keepsPoint' | 'nearestVisibleSurface' | 'nodeOccurrence' | 'getSectionClip'>,
): AnnotationSnapshot {
  const clip = host.getSectionClip();
  if (frame === null) {
    return Object.freeze({
      frame: null,
      viewport: null,
      section: clip ? Object.freeze({ nodeId: clip.nodeId, revision: clip.revision, poseRevision: clip.poseRevision }) : null,
      visible: Object.freeze([]),
      hidden: Object.freeze(annotations.map((item) => hiddenOf(item, 'unavailable'))),
      style: ANNOTATION_STYLE,
    });
  }
  const identity = frameIdentity(frame);
  const section = clip ? Object.freeze({ nodeId: clip.nodeId, revision: clip.revision, poseRevision: clip.poseRevision }) : null;
  const viewport = frame.viewport
    ? Object.freeze({
        originCss: Object.freeze([frame.viewport.originCss[0], frame.viewport.originCss[1]] as const),
        widthCss: frame.viewport.widthCss,
        heightCss: frame.viewport.heightCss,
        pixelRatio: frame.viewport.pixelRatio,
        drawingBuffer: Object.freeze([frame.viewport.drawingBuffer[0], frame.viewport.drawingBuffer[1]] as const),
      })
    : null;
  const visible: VisibleAnnotation[] = [];
  const hidden: HiddenAnnotation[] = [];
  const unavailable = frame.binding === null || (clip !== null && clip.poseRevision > frame.poseRevision);

  for (const item of annotations) {
    if (unavailable) {
      hidden.push(hiddenOf(item, 'unavailable'));
      continue;
    }
    const occurrence = host.nodeOccurrence(item.nodeId);
    if (!occurrence || occurrence.occurrenceKey !== item.occurrenceKey) {
      hidden.push(hiddenOf(item, 'missing-node'));
      continue;
    }
    const h = frameLocalCadToWorld(frame, item.nodeId);
    if (!h) {
      hidden.push(hiddenOf(item, 'missing-node'));
      continue;
    }
    const anchorWorld = new THREE.Vector3(item.localCadPointMm[0], item.localCadPointMm[1], item.localCadPointMm[2]).applyMatrix4(h);
    const labelWorld = new THREE.Vector3(
      item.localCadPointMm[0] + item.label_offset_local_mm[0],
      item.localCadPointMm[1] + item.label_offset_local_mm[1],
      item.localCadPointMm[2] + item.label_offset_local_mm[2],
    ).applyMatrix4(h);
    if (!Number.isFinite(anchorWorld.x) || !Number.isFinite(anchorWorld.y) || !Number.isFinite(anchorWorld.z)) {
      hidden.push(hiddenOf(item, 'missing-node'));
      continue;
    }
    const anchorClient = frameWorldToClientCss(frame, anchorWorld);
    const labelClient = frameWorldToClientCss(frame, labelWorld);
    if (!anchorClient || !labelClient) {
      hidden.push(hiddenOf(item, 'behind-camera'));
      continue;
    }
    if (!host.keepsPoint(item.nodeId, anchorWorld)) {
      hidden.push(hiddenOf(item, 'clipped'));
      continue;
    }
    const ray = frameRayThroughPoint(frame, anchorWorld);
    if (!ray) {
      hidden.push(hiddenOf(item, 'behind-camera'));
      continue;
    }
    const surface = host.nearestVisibleSurface(ray);
    if (!surface) {
      hidden.push(hiddenOf(item, 'no-surface'));
      continue;
    }
    const anchorDepthM = anchorWorld.clone().sub(ray.origin).dot(ray.direction);
    const surfaceDepthM = surface.clone().sub(ray.origin).dot(ray.direction);
    if (anchorDepthM - surfaceDepthM > ANNOTATION_SAME_DEPTH_TOLERANCE_M) {
      hidden.push(hiddenOf(item, 'occluded'));
      continue;
    }
    const originCss = frame.viewport.originCss;
    visible.push(Object.freeze({
      id: item.id,
      text: item.text,
      occurrenceKey: item.occurrenceKey,
      nodeId: item.nodeId,
      ...(item.entityId !== undefined ? { entityId: item.entityId } : {}),
      ...(item.topologyToken !== undefined ? { topologyToken: item.topologyToken } : {}),
      localCadPointMm: item.localCadPointMm,
      label_offset_local_mm: item.label_offset_local_mm,
      anchorWorldM: tuple(anchorWorld),
      labelWorldM: tuple(labelWorld),
      anchorCss: Object.freeze([anchorClient[0] - originCss[0], anchorClient[1] - originCss[1]] as const),
      labelCss: Object.freeze([labelClient[0] - originCss[0], labelClient[1] - originCss[1]] as const),
      anchorClientCss: Object.freeze([anchorClient[0], anchorClient[1]] as const),
      labelClientCss: Object.freeze([labelClient[0], labelClient[1]] as const),
      anchorDepthM,
      surfaceDepthM,
    }));
  }
  return Object.freeze({
    frame: identity,
    viewport,
    section,
    visible: Object.freeze(visible),
    hidden: Object.freeze(hidden),
    style: ANNOTATION_STYLE,
  });
}

/** The annotations of one viewport and their latest same-frame snapshot. */
export class AnnotationLayer {
  private items: readonly AnnotationItem[] = Object.freeze([]);
  private snapshotValue: AnnotationSnapshot = EMPTY_ANNOTATION_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribe: () => void;
  private disposed = false;

  constructor(private readonly host: AnnotationLayerHost) {
    this.unsubscribe = host.onFramePresented((frame) => {
      if (this.disposed) return;
      this.refresh(frame ?? host.presentedFrame());
    });
  }

  setAnnotations(items: readonly AnnotationItem[]): void {
    if (this.disposed) return;
    this.items = Object.freeze([...items]);
    this.refresh(this.host.presentedFrame());
  }

  /** Re-evaluate with the current state and ask for one more presented frame. */
  rebuild(): void {
    if (this.disposed) return;
    this.refresh(this.host.presentedFrame());
    this.host.requestFrame();
  }

  snapshot(): AnnotationSnapshot {
    return this.snapshotValue;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe();
    this.listeners.clear();
  }

  private refresh(frame: PresentedFrame | null): void {
    this.snapshotValue = evaluateAnnotations(this.items, frame, this.host);
    for (const listener of [...this.listeners]) listener();
  }
}
