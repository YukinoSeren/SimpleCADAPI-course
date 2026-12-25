/** Editable 3D annotations (IA-04): the saved anchors, their same-frame visibility against the active section and
 * geometry, and the read-only snapshot IA-06 composes into the course PNG.
 *
 * An annotation is a point anchor in one part's local CAD millimetres (`occurrenceKey + localCadPointMm`) plus the
 * text and a label offset in the same local frame.  Its world position is recomputed from the presented frame's poses
 * (`H = R D F`, scene/presented-frame.ts); the stored local point never changes with an explode step or a section clip.
 *
 * Visibility is evaluated for ONE presented frame, in `onFramePresented` (never between frames with an older frame's
 * poses and the current scene's state):
 * - `frame.binding` must be non-null (the viewport shows the model the page vouches for) and the node must still be
 *   the annotation's instance (`occurrenceKey`), otherwise the annotation is hidden until the next consistent frame.
 * - A rebinding is never trusted by occurrence key alone: it waits for `previewState.gate()` to be open with the
 *   frame's binding current; with a verified `modelRevision` a different revision marks the note changed, and
 *   otherwise a unique occurrence resolution with the same creation-time `definitionBindingKey` restores the note.
 *   Until then it is hidden and marked pending verification.  `resolveAnnotationBinding` is the single decision the
 *   overlay and the list statuses both use.
 * - The anchor must survive the active section (`keepsPoint`).  Then the sightline compares the anchor with the first
 *   visible model surface (`nearestVisibleSurface`): a surface closer than the anchor by more than
 *   `ANNOTATION_SAME_DEPTH_TOLERANCE_M` (1e-6 m) hides the whole annotation.  For that sightline only, a face or edge
 *   anchor is first put back onto the same entity's current mesh (`snapAnchorToMesh`: nearest triangle of the same
 *   face or nearest segment of the same edge polyline, within `LOD_LEVELS[0].linear`), so a finer tessellation does not
 *   hide its own anchor; the saved local anchor and the displayed point never move, vertex anchors need no snapping,
 *   and there is no same-node/whole-part exemption.  An edge anchor additionally tolerates the independent chord
 *   mismatch between its curved polyline and the adjacent face mesh (`isOwnEdgeMeshPoint`): only a same-instance hit
 *   point inside the curved edge's chord band is excused, while straight edges and other instances keep the strict
 *   1 µm comparison.  No surface along the ray means nothing is in front: a valid anchor that passed `keepsPoint`
 *   stays visible (outline vertices and edges included) with `surfaceDepthM: null`.
 *
 * The snapshot carries the frame identity (E-05), the section target/revision/poseRevision it was evaluated under, the
 * visible annotations with client CSS pixels and canvas-local CSS pixels for the anchor and label, the frozen label
 * box (lines, width/height, padding, line height, font), the hidden ones with a reason, and the shared style.
 * IA-06 must freeze this snapshot together with the presented frame and check BOTH `sameFrame(frame, snapshot.frame)`
 * and the section identity `{nodeId, revision}` before composing arrows and text (a pose revision alone misses a
 * section plane that moved without a pose change).  Nothing here captures pixels. */

import * as THREE from 'three';

import type { InspectionHit } from '../lib/inspection-contracts';
import { entityKindAndToken } from './inspection-hit';
import { frameIdentity, frameLocalCadToWorld, frameWorldToClientCss, type FrameIdentity, type PresentedFrame } from './presented-frame';
import { ANNOTATION_SAME_DEPTH_TOLERANCE_M } from './section-pick';
import type { SectionClipState } from './section-clip';

export type AnnotationVec3Mm = readonly [number, number, number];

/** One editable annotation in the viewport.  Its fields match the inspection record's annotation entry, so saving
 * (IA-05) can serialise it without reshaping; `nodeId` is the live node the anchor resolves to.  `bindingId` and
 * `modelRevision` keep the creation-time binding/version for the model-change check. */
export type AnnotationItem = {
  readonly id: string;
  readonly text: string;
  readonly occurrenceKey: string;
  readonly nodeId: string;
  readonly definitionBindingKey?: string;
  readonly entityId?: string;
  readonly topologyToken?: string;
  readonly localCadPointMm: AnnotationVec3Mm;
  readonly label_offset_local_mm: AnnotationVec3Mm;
  readonly poseRevision?: number;
  readonly anchor_world_mm_at_save: AnnotationVec3Mm;
  readonly bindingId?: string | null;
  readonly modelRevision?: string;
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

/** The frozen label-box layout (CSS pixels) shared by the viewport overlay and IA-06. */
export type AnnotationLabelLayout = {
  readonly lines: readonly string[];
  readonly widthPx: number;
  readonly heightPx: number;
  readonly lineHeightPx: number;
  readonly paddingXPx: number;
  readonly paddingYPx: number;
  readonly borderPx: number;
  readonly fontSizePx: number;
  readonly fontFamily: string;
  readonly maxWidthPx: number;
};

export const ANNOTATION_LABEL_MAX_WIDTH_PX = 224;
/** Screen-space label offset preference chosen at creation, in CSS pixels: right 60 px and up 40 px, kept inside
 * the canvas and clear of the anchor/arrow/leader. */
export const ANNOTATION_LABEL_OFFSET_PX = Object.freeze({ right: 60, up: 40, margin: 4 });
/** Minimum visible leader-line length (CSS px) beyond the arrowhead between the label box and the anchor. */
export const ANNOTATION_LABEL_LEADER_GAP_PX = 12;

const LABEL_PADDING_X = 6;
const LABEL_PADDING_Y = 2;
const LABEL_BORDER = 1;
const LABEL_LINE_HEIGHT = 16;

function codePointWidth(codePoint: number, fontSize: number): number {
  if (codePoint >= 0x2e80) return fontSize;
  if (codePoint === 0x20 || codePoint === 0x09) return fontSize * 0.33;
  return fontSize * 0.6;
}

function estimatedWidthPx(text: string, fontSize: number): number {
  let width = 0;
  for (const char of text) width += codePointWidth(char.codePointAt(0)!, fontSize);
  return width;
}

let measureContext: CanvasRenderingContext2D | null | undefined;
let measureDocument: Document | undefined;

function textMeasureContext(): CanvasRenderingContext2D | null {
  if (typeof document === 'undefined') return null;
  if (measureContext && measureDocument === document) return measureContext;
  measureDocument = document;
  try {
    measureContext = document.createElement('canvas').getContext('2d') as CanvasRenderingContext2D | null;
  } catch {
    measureContext = null;
  }
  return measureContext ?? null;
}

/** Width of *text* in CSS px with the annotation font: Canvas2D measureText in the browser (frozen into labelBox for
 * IA-06), falling back to the glyph estimate when no canvas is available (unit-test node environment). */
function textWidthPx(text: string, fontSize: number, fontFamily: string): number {
  const context = textMeasureContext();
  if (context && typeof context.measureText === 'function') {
    try {
      context.font = `${fontSize}px ${fontFamily}`;
      const width = context.measureText(text).width;
      if (typeof width === 'number' && Number.isFinite(width) && width >= 0) return width;
    } catch {
      // fall through to the estimate
    }
  }
  return estimatedWidthPx(text, fontSize);
}

/** Tabs in annotation labels expand at fixed 4-column stops (in code points) before measuring and wrapping.  The
 * frozen `labelBox.lines` therefore contain spaces only, so the viewport overlay, IA-06's Canvas2D composition and the
 * Canvas2D width measurement all use the same tab rule. */
export const ANNOTATION_TAB_WIDTH_SPACES = 4;

export function expandAnnotationTabs(line: string): string {
  let expanded = '';
  let column = 0;
  for (const char of line) {
    if (char === '\t') {
      const spaces = ANNOTATION_TAB_WIDTH_SPACES - (column % ANNOTATION_TAB_WIDTH_SPACES);
      expanded += ' '.repeat(spaces);
      column += spaces;
    } else {
      expanded += char;
      column += 1;
    }
  }
  return expanded;
}

function wrapLine(raw: string, fontSize: number, fontFamily: string, contentMaxWidth: number): string[] {
  const chars = [...raw];
  const tokens: string[] = [];
  for (let i = 0; i < chars.length;) {
    const char = chars[i];
    if (char === ' ' || char === '\t') {
      let j = i + 1;
      while (j < chars.length && (chars[j] === ' ' || chars[j] === '\t')) j++;
      tokens.push(chars.slice(i, j).join(''));
      i = j;
    } else if (char.codePointAt(0)! >= 0x2e80) {
      tokens.push(char);
      i++;
    } else {
      let j = i + 1;
      while (j < chars.length && chars[j] !== ' ' && chars[j] !== '\t' && chars[j].codePointAt(0)! < 0x2e80) j++;
      tokens.push(chars.slice(i, j).join(''));
      i = j;
    }
  }
  const lines: string[] = [];
  let line = '';
  for (const token of tokens) {
    if (line === '' && token.trim() === '') continue;
    if (textWidthPx(line + token, fontSize, fontFamily) <= contentMaxWidth) {
      line += token;
      continue;
    }
    if (line !== '') {
      lines.push(line.trimEnd());
      line = '';
      if (token.trim() === '') continue;
    }
    let chunk = '';
    for (const char of token) {
      if (chunk !== '' && textWidthPx(chunk + char, fontSize, fontFamily) > contentMaxWidth) {
        lines.push(chunk);
        chunk = '';
      }
      chunk += char;
    }
    line = chunk;
  }
  lines.push(line.trimEnd());
  return lines;
}

/** Deterministic line breaks and box size for an annotation label (CSS pixels). */
export function layoutAnnotationLabel(text: string, style: AnnotationStyle = ANNOTATION_STYLE): AnnotationLabelLayout {
  const fontSize = style.fontSizePx;
  const contentMaxWidth = ANNOTATION_LABEL_MAX_WIDTH_PX - 2 * (LABEL_PADDING_X + LABEL_BORDER);
  const lines = text.split('\n').flatMap((line) => wrapLine(expandAnnotationTabs(line), fontSize, style.fontFamily, contentMaxWidth));
  if (!lines.length) lines.push('');
  const widest = Math.max(...lines.map((line) => textWidthPx(line, fontSize, style.fontFamily)));
  const widthPx = Math.max(1, Math.ceil(Math.min(contentMaxWidth, widest) + 2 * (LABEL_PADDING_X + LABEL_BORDER)));
  const heightPx = lines.length * LABEL_LINE_HEIGHT + 2 * (LABEL_PADDING_Y + LABEL_BORDER);
  return Object.freeze({
    lines: Object.freeze(lines),
    widthPx,
    heightPx,
    lineHeightPx: LABEL_LINE_HEIGHT,
    paddingXPx: LABEL_PADDING_X,
    paddingYPx: LABEL_PADDING_Y,
    borderPx: LABEL_BORDER,
    fontSizePx: fontSize,
    fontFamily: style.fontFamily,
    maxWidthPx: ANNOTATION_LABEL_MAX_WIDTH_PX,
  });
}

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
  | 'missing-node'
  | 'unavailable'
  | 'behind-camera'
  | 'model-changed'
  | 'unverified';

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
  /** World anchors (Three world metres) at this frame's poses.  The label position is the displayed (arrow-avoiding)
   * placement of this frame; `label_offset_local_mm` remains the annotation's saved local offset. */
  readonly anchorWorldM: AnnotationVec3Mm;
  readonly labelWorldM: AnnotationVec3Mm;
  /** Canvas-local CSS pixels (relative to the canvas top-left). */
  readonly anchorCss: readonly [number, number];
  readonly labelCss: readonly [number, number];
  /** Client CSS pixels from the frame's viewport origin. */
  readonly anchorClientCss: readonly [number, number];
  readonly labelClientCss: readonly [number, number];
  /** Depth along the occlusion sightline ray to the anchor (the snapped mesh point for a face/edge anchor) and to
   * the nearest visible surface (metres); null: no surface in front (no occluder). */
  readonly anchorDepthM: number;
  readonly surfaceDepthM: number | null;
  /** Frozen label box: wrapped lines, width/height, padding, line height and font in CSS pixels. */
  readonly labelBox: AnnotationLabelLayout;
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

export type ModelRevisionInfo = {
  readonly status: 'verified' | 'unverifiable';
  readonly modelRevision: string | null;
};

/** What the annotation layer reads from the viewport (SceneView implements it). */
export type SurfaceHit = {
  readonly point: THREE.Vector3;
  readonly nodeId: string | null;
  readonly entityId: string | null;
  /** World-space normal of the hit triangle plane (for the edge / adjacent-face mismatch check). */
  readonly normal?: THREE.Vector3 | null;
};

export type AnnotationLayerHost = {
  presentedFrame(): PresentedFrame | null;
  keepsPoint(nodeId: string, worldPoint: THREE.Vector3): boolean;
  nearestVisibleSurface(ray: THREE.Ray): THREE.Vector3 | null;
  /** The same query with the hit instance/entity identity (for the edge / adjacent-face mesh mismatch check). */
  nearestVisibleSurfaceHit?(ray: THREE.Ray): SurfaceHit | null;
  /** Whether a surface point (part-local CAD mm) lies within the chord band of this anchor edge's curved polyline;
   * only such same-instance hits are excused as own mesh mismatch, not real occluders. */
  isOwnEdgeMeshPoint?(
    nodeId: string,
    entityId: string,
    faceEntityId: string | null,
    anchorLocalCadMm: AnnotationVec3Mm,
    pointLocalCadMm: AnnotationVec3Mm,
    facePlaneDistanceMm: number | null,
  ): boolean;
  /** Called once per annotation evaluation before the per-annotation queries (cache meshes/world matrices). */
  prepareSurfaceQueries?(): void;
  /** Nearest point on the same entity's current mesh for the occlusion sightline only (cached per geometry/list). */
  snapAnchorToMesh?(
    nodeId: string,
    anchorLocalCadMm: AnnotationVec3Mm,
    entityId: string | undefined,
    kind: 'face' | 'edge',
  ): AnnotationVec3Mm;
  /** Whether a rebind may restore notes for the frame whose binding is `frameBindingId`: previewState.gate() is open,
   * its binding is the frame's, and the viewport's current binding is the frame's too. */
  restoreGate?(frameBindingId: string | null): boolean;
  getSectionClip(): Pick<SectionClipState, 'nodeId' | 'revision' | 'poseRevision'> | null;
  nodeOccurrence(nodeId: string): { readonly occurrenceKey: string; readonly definitionBindingKey: string } | null;
  /** The node on screen that uniquely owns `occurrenceKey`, or null (none / ambiguous). */
  nodeIdForOccurrence?(occurrenceKey: string): string | null;
  /** The current model's verified revision, when the page can supply one (E-02b). */
  modelRevision?(): ModelRevisionInfo | null;
  onFramePresented(listener: (frame: PresentedFrame) => void): () => void;
  requestFrame(): void;
};

/** The shared binding decision for one annotation (overlay visibility and list status both call this). */
export type AnnotationBindingContext = {
  readonly bindingId: string | null;
  readonly gateAllowed: boolean;
  readonly revision: ModelRevisionInfo | null;
  nodeOccurrence(nodeId: string): { readonly occurrenceKey: string; readonly definitionBindingKey: string } | null;
  nodeIdForOccurrence?(occurrenceKey: string): string | null;
};

export type AnnotationBindingResolution =
  | { readonly status: 'current'; readonly nodeId: string }
  | { readonly status: 'restored'; readonly nodeId: string }
  | { readonly status: 'model-changed' }
  | { readonly status: 'unverified' };

/** Resolve which live node an annotation draws on, or why it must stay hidden.  A different binding is never trusted
 * by occurrence key alone: it waits for the gate (`gateAllowed`) and a matching frame binding, then resolves the
 * occurrence uniquely and requires both definitionBindingKeys to be present and equal.  A verified revision conflict
 * has priority and marks the note model-changed; until E-02b's typed revision is wired, the definition key is the
 * transition rule. */
export function resolveAnnotationBinding(
  item: Pick<AnnotationItem, 'bindingId' | 'nodeId' | 'occurrenceKey' | 'definitionBindingKey' | 'modelRevision'>,
  context: AnnotationBindingContext,
): AnnotationBindingResolution {
  if (item.bindingId === undefined || item.bindingId === context.bindingId) {
    return Object.freeze({ status: 'current', nodeId: item.nodeId });
  }
  const stored = item.modelRevision;
  if (context.revision?.status === 'verified' && stored !== undefined && stored !== context.revision.modelRevision) {
    return Object.freeze({ status: 'model-changed' });
  }
  if (!context.gateAllowed) return Object.freeze({ status: 'unverified' });
  const resolved = context.nodeIdForOccurrence?.(item.occurrenceKey) ?? null;
  const occurrence = resolved ? context.nodeOccurrence(resolved) : null;
  if (!resolved || !occurrence || occurrence.occurrenceKey !== item.occurrenceKey
    || item.definitionBindingKey === undefined || occurrence.definitionBindingKey !== item.definitionBindingKey) {
    return Object.freeze({ status: 'unverified' });
  }
  return Object.freeze({ status: 'restored', nodeId: resolved });
}

const FALLBACK_LABEL_OFFSET: AnnotationVec3Mm = Object.freeze([6, 6, 0]);
const tuple = (v: THREE.Vector3): AnnotationVec3Mm => Object.freeze([v.x, v.y, v.z] as const);
const finiteVec = (v: AnnotationVec3Mm): boolean => v.every((c) => Number.isFinite(c));
const finite = (v: THREE.Vector3): boolean => Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);

/** The trimmed annotation text, or null when it is empty. */
export function annotationText(raw: string): string | null {
  const text = raw.trim();
  return text.length > 0 ? text : null;
}

export type ViewportRect = {
  readonly originCss: readonly [number, number];
  readonly widthCss: number;
  readonly heightCss: number;
};

/** Whether a client CSS point lies inside the canvas viewport rectangle. */
export function isPointInViewport(point: readonly [number, number], viewport: ViewportRect): boolean {
  return point[0] >= viewport.originCss[0] && point[0] <= viewport.originCss[0] + viewport.widthCss
    && point[1] >= viewport.originCss[1] && point[1] <= viewport.originCss[1] + viewport.heightCss;
}

/** Whether a label box centered at client CSS (x, y) stays inside the canvas with the placement margin. */
function labelBoxInsideViewport(
  centerX: number,
  centerY: number,
  box: AnnotationLabelLayout,
  viewport: ViewportRect,
): boolean {
  const margin = ANNOTATION_LABEL_OFFSET_PX.margin;
  const left = centerX - box.widthPx / 2;
  const right = centerX + box.widthPx / 2;
  const top = centerY - box.heightPx / 2;
  const bottom = centerY + box.heightPx / 2;
  return left >= viewport.originCss[0] + margin
    && right <= viewport.originCss[0] + viewport.widthCss - margin
    && top >= viewport.originCss[1] + margin
    && bottom <= viewport.originCss[1] + viewport.heightCss - margin;
}

/** Whether a label box centered at (dx, dy) relative to the anchor leaves at least the arrowhead + leader clearance
 * on one axis, so neither the arrowhead nor the visible part of the leader lies under the label. */
function labelBoxClearsAnchor(
  dx: number,
  dy: number,
  box: AnnotationLabelLayout,
  style: AnnotationStyle,
): boolean {
  const clearance = style.arrowLengthPx + ANNOTATION_LABEL_LEADER_GAP_PX;
  const halfWidth = box.widthPx / 2;
  const halfHeight = box.heightPx / 2;
  return dx + halfWidth <= -clearance || dx - halfWidth >= clearance
    || dy + halfHeight <= -clearance || dy - halfHeight >= clearance;
}

/** Label-box center in canvas-local CSS px.  The box is kept at least `arrowLengthPx + leaderGap` away from the anchor
 * on one axis so multi-line text never covers the arrowhead or its leader; the preferred side is right/up, then the
 * other quadrants, always clamped inside the canvas. */
function placeLabelBox(
  anchorX: number,
  anchorY: number,
  box: AnnotationLabelLayout,
  widthCss: number,
  heightCss: number,
  style: AnnotationStyle,
): readonly [number, number] {
  const margin = ANNOTATION_LABEL_OFFSET_PX.margin;
  const halfWidth = box.widthPx / 2;
  const halfHeight = box.heightPx / 2;
  const minX = halfWidth + margin;
  const maxX = widthCss - halfWidth - margin;
  const minY = halfHeight + margin;
  const maxY = heightCss - halfHeight - margin;
  const clampX = (x: number): number => (minX <= maxX ? Math.min(maxX, Math.max(minX, x)) : widthCss / 2);
  const clampY = (y: number): number => (minY <= maxY ? Math.min(maxY, Math.max(minY, y)) : heightCss / 2);
  const clearance = style.arrowLengthPx + ANNOTATION_LABEL_LEADER_GAP_PX;
  const offsetX = Math.max(ANNOTATION_LABEL_OFFSET_PX.right, halfWidth + clearance);
  const offsetY = Math.max(ANNOTATION_LABEL_OFFSET_PX.up, halfHeight + clearance);
  for (const [dx, dy] of [[offsetX, -offsetY], [-offsetX, -offsetY], [offsetX, offsetY], [-offsetX, offsetY]] as const) {
    const cx = clampX(anchorX + dx);
    const cy = clampY(anchorY + dy);
    if (labelBoxClearsAnchor(cx - anchorX, cy - anchorY, box, style)) return [cx, cy];
  }
  let dx: number = ANNOTATION_LABEL_OFFSET_PX.right;
  if (anchorX + dx + halfWidth > widthCss - margin) dx = -ANNOTATION_LABEL_OFFSET_PX.right;
  let dy: number = -ANNOTATION_LABEL_OFFSET_PX.up;
  if (anchorY + dy - halfHeight < margin) dy = ANNOTATION_LABEL_OFFSET_PX.up;
  return [clampX(anchorX + dx), clampY(anchorY + dy)];
}

/** A label offset in the part's local CAD mm, chosen at creation (and refreshed when edited): the default right 60 /
 * up 40 CSS px preference in the frame, moved farther out when the frozen label box is too large so the box stays
 * clear of the anchor, arrowhead and a short leader, and kept inside the canvas.  The screen placement is converted
 * to local CAD mm through the anchor's pose at the anchor's depth, so it then follows the part transform and is not
 * rewritten by camera moves. */
export function defaultLabelOffsetLocalMm(
  frame: PresentedFrame | null,
  nodeId: string,
  localCadPointMm: AnnotationVec3Mm,
  text = '',
  style: AnnotationStyle = ANNOTATION_STYLE,
): AnnotationVec3Mm {
  if (!frame) return FALLBACK_LABEL_OFFSET;
  const h = frameLocalCadToWorld(frame, nodeId);
  if (!h) return FALLBACK_LABEL_OFFSET;
  const inverse = h.clone().invert();
  const det = inverse.determinant();
  if (!Number.isFinite(det) || Math.abs(det) < 1e-30) return FALLBACK_LABEL_OFFSET;
  const anchorWorld = new THREE.Vector3(localCadPointMm[0], localCadPointMm[1], localCadPointMm[2]).applyMatrix4(h);
  const anchorClient = frameWorldToClientCss(frame, anchorWorld);
  if (!anchorClient || !finite(anchorWorld)) return FALLBACK_LABEL_OFFSET;
  const { widthCss, heightCss, originCss } = frame.viewport;
  if (!(widthCss > 0) || !(heightCss > 0)) return FALLBACK_LABEL_OFFSET;
  const anchorX = anchorClient[0] - originCss[0];
  const anchorY = anchorClient[1] - originCss[1];

  const box = layoutAnnotationLabel(text || ' ', style);
  const [labelX, labelY] = placeLabelBox(anchorX, anchorY, box, widthCss, heightCss, style);

  const view = new THREE.Matrix4().fromArray(frame.camera.viewMatrix as number[]);
  const projection = new THREE.Matrix4().fromArray(frame.camera.projectionMatrix as number[]);
  const viewProjection = new THREE.Matrix4().multiplyMatrices(projection, view);
  const clip = new THREE.Vector4(anchorWorld.x, anchorWorld.y, anchorWorld.z, 1).applyMatrix4(viewProjection);
  if (!Number.isFinite(clip.w) || !(clip.w > 0)) return FALLBACK_LABEL_OFFSET;
  const ndcX = (2 * labelX) / widthCss - 1;
  const ndcY = 1 - (2 * labelY) / heightCss;
  const ndcZ = clip.z / clip.w;
  const inverseViewProjection = viewProjection.clone().invert();
  const labelClip = new THREE.Vector4(ndcX, ndcY, ndcZ, 1).applyMatrix4(inverseViewProjection);
  if (!Number.isFinite(labelClip.w) || Math.abs(labelClip.w) < 1e-12) return FALLBACK_LABEL_OFFSET;
  const labelWorld = new THREE.Vector3(labelClip.x / labelClip.w, labelClip.y / labelClip.w, labelClip.z / labelClip.w);
  if (!finite(labelWorld)) return FALLBACK_LABEL_OFFSET;
  const labelLocal = labelWorld.applyMatrix4(inverse);
  const offset: AnnotationVec3Mm = [
    labelLocal.x - localCadPointMm[0],
    labelLocal.y - localCadPointMm[1],
    labelLocal.z - localCadPointMm[2],
  ];
  return finiteVec(offset) ? Object.freeze(offset) : FALLBACK_LABEL_OFFSET;
}

/** An annotation from a shared hit.  Returns null for empty text.  The anchor is the hit's part-local CAD point; the
 * world point saved alongside is only the creation-time reference (worldPointM × 1000, CAD world mm).  `frame` must
 * be the frame the click saw; `modelRevision` is the verified revision at creation when available. */
export function createAnnotationItem(
  hit: InspectionHit,
  id: string,
  rawText: string,
  frame: PresentedFrame | null,
  modelRevision?: string | null,
): AnnotationItem | null {
  const text = annotationText(rawText);
  if (text === null) return null;
  const local: AnnotationVec3Mm = Object.freeze([hit.localCadPointMm[0], hit.localCadPointMm[1], hit.localCadPointMm[2]]);
  const labelOffset = defaultLabelOffsetLocalMm(frame, hit.nodeId, local, text);
  const world = hit.worldPointM;
  return Object.freeze({
    id,
    text,
    occurrenceKey: hit.occurrenceKey,
    nodeId: hit.nodeId,
    definitionBindingKey: hit.definitionBindingKey,
    ...(hit.entityId !== null ? { entityId: hit.entityId } : {}),
    ...(hit.topologyToken !== undefined ? { topologyToken: hit.topologyToken } : {}),
    localCadPointMm: local,
    label_offset_local_mm: labelOffset,
    poseRevision: hit.poseRevision,
    anchor_world_mm_at_save: Object.freeze([world[0] * 1000, world[1] * 1000, world[2] * 1000] as const),
    bindingId: hit.bindingId,
    ...(typeof modelRevision === 'string' ? { modelRevision } : {}),
  });
}

/** The same annotation with edited text.  Empty or blank text keeps null.  The label offset is refreshed only when
 * the anchor is currently visible in *frame* AND the old offset with the new box would cover the arrowhead/leader;
 * editing a visible short note, or editing while the anchor is off-screen/occluded, keeps the saved local offset. */
export function withAnnotationText(
  item: AnnotationItem,
  rawText: string,
  frame: PresentedFrame | null = null,
  anchorVisible = false,
): AnnotationItem | null {
  const text = annotationText(rawText);
  if (text === null) return null;
  let labelOffset = item.label_offset_local_mm;
  if (frame !== null && anchorVisible) {
    const h = frameLocalCadToWorld(frame, item.nodeId);
    if (h) {
      const anchorWorld = new THREE.Vector3(item.localCadPointMm[0], item.localCadPointMm[1], item.localCadPointMm[2]).applyMatrix4(h);
      const labelWorld = new THREE.Vector3(
        item.localCadPointMm[0] + item.label_offset_local_mm[0],
        item.localCadPointMm[1] + item.label_offset_local_mm[1],
        item.localCadPointMm[2] + item.label_offset_local_mm[2],
      ).applyMatrix4(h);
      const anchorClient = frameWorldToClientCss(frame, anchorWorld);
      const labelClient = frameWorldToClientCss(frame, labelWorld);
      if (anchorClient && labelClient && isPointInViewport(anchorClient, frame.viewport)) {
        const nextBox = layoutAnnotationLabel(text, ANNOTATION_STYLE);
        const oldBox = layoutAnnotationLabel(item.text, ANNOTATION_STYLE);
        const dx = labelClient[0] - anchorClient[0];
        const dy = labelClient[1] - anchorClient[1];
        // Recompute only when the edit itself introduces the overlap or pushes the box out of the canvas: if the old
        // box already failed at this camera (e.g. zoomed far out), keep the saved offset for when the camera returns.
        const oldClears = labelBoxClearsAnchor(dx, dy, oldBox, ANNOTATION_STYLE);
        const grewOverArrow = !labelBoxClearsAnchor(dx, dy, nextBox, ANNOTATION_STYLE) && oldClears;
        const oldInside = labelBoxInsideViewport(labelClient[0], labelClient[1], oldBox, frame.viewport);
        const leftCanvas = !labelBoxInsideViewport(labelClient[0], labelClient[1], nextBox, frame.viewport) && oldInside;
        if (grewOverArrow || leftCanvas) {
          const next = defaultLabelOffsetLocalMm(frame, item.nodeId, item.localCadPointMm, text);
          if (next !== FALLBACK_LABEL_OFFSET) labelOffset = next;
        }
      }
    }
  }
  return Object.freeze({ ...item, text, label_offset_local_mm: labelOffset });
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
  if (!finite(origin)) return null;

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

/** One frozen label layout per annotation item: computed once (Canvas2D measureText in the browser), reused across
 * frames, and recomputed automatically when an edit replaces the item (new object). */
const labelLayoutCache = new WeakMap<AnnotationItem, AnnotationLabelLayout>();
function labelLayoutFor(item: AnnotationItem): AnnotationLabelLayout {
  let layout = labelLayoutCache.get(item);
  if (!layout) {
    layout = layoutAnnotationLabel(item.text, ANNOTATION_STYLE);
    labelLayoutCache.set(item, layout);
  }
  return layout;
}

/** Evaluate every annotation for one presented frame.  Pure apart from the live section/occlusion queries it reads. */
export function evaluateAnnotations(
  annotations: readonly AnnotationItem[],
  frame: PresentedFrame | null,
  host: Pick<AnnotationLayerHost, 'keepsPoint' | 'nearestVisibleSurface' | 'nodeOccurrence' | 'getSectionClip'> &
    Partial<Pick<AnnotationLayerHost, 'prepareSurfaceQueries' | 'nearestVisibleSurfaceHit' | 'isOwnEdgeMeshPoint' | 'snapAnchorToMesh' | 'restoreGate' | 'modelRevision' | 'nodeIdForOccurrence'>>,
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
  const bindingNow = frame.binding?.bindingId ?? null;
  const gateAllowed = host.restoreGate?.(bindingNow) ?? false;
  const revisionNow = host.modelRevision?.() ?? null;
  host.prepareSurfaceQueries?.();

  for (const item of annotations) {
    if (unavailable) {
      hidden.push(hiddenOf(item, 'unavailable'));
      continue;
    }
    const binding = resolveAnnotationBinding(item, {
      bindingId: bindingNow,
      gateAllowed,
      revision: revisionNow,
      nodeOccurrence: (nodeId) => host.nodeOccurrence(nodeId),
      ...(host.nodeIdForOccurrence ? { nodeIdForOccurrence: host.nodeIdForOccurrence } : {}),
    });
    if (binding.status === 'model-changed' || binding.status === 'unverified') {
      hidden.push(hiddenOf(item, binding.status));
      continue;
    }
    const evalNodeId = binding.nodeId;
    const occurrence = host.nodeOccurrence(evalNodeId);
    if (!occurrence || occurrence.occurrenceKey !== item.occurrenceKey) {
      hidden.push(hiddenOf(item, 'missing-node'));
      continue;
    }
    const h = frameLocalCadToWorld(frame, evalNodeId);
    if (!h) {
      hidden.push(hiddenOf(item, 'missing-node'));
      continue;
    }
    const anchorWorld = new THREE.Vector3(item.localCadPointMm[0], item.localCadPointMm[1], item.localCadPointMm[2]).applyMatrix4(h);
    if (!finite(anchorWorld)) {
      hidden.push(hiddenOf(item, 'missing-node'));
      continue;
    }
    const anchorClient = frameWorldToClientCss(frame, anchorWorld);
    if (!anchorClient) {
      hidden.push(hiddenOf(item, 'behind-camera'));
      continue;
    }
    if (!host.keepsPoint(evalNodeId, anchorWorld)) {
      hidden.push(hiddenOf(item, 'clipped'));
      continue;
    }
    let labelWorld = new THREE.Vector3(
      item.localCadPointMm[0] + item.label_offset_local_mm[0],
      item.localCadPointMm[1] + item.label_offset_local_mm[1],
      item.localCadPointMm[2] + item.label_offset_local_mm[2],
    ).applyMatrix4(h);
    let labelClient = finite(labelWorld) ? frameWorldToClientCss(frame, labelWorld) : null;
    const displayBox = labelLayoutFor(item);
    // Anchor and original label-point projection failures are separate: with a very close camera the saved local label
    // offset can put the label point behind the camera while the anchor is still visible.  If the anchor is on canvas,
    // recompute a display-only placement at the anchor depth; the saved local offset is never rewritten and overlay +
    // IA-06 consume this same snapshot position.
    const anchorOnCanvas = isPointInViewport(anchorClient, frame.viewport);
    const needsDisplayPlacement = labelClient === null
      || !labelBoxClearsAnchor(labelClient[0] - anchorClient[0], labelClient[1] - anchorClient[1], displayBox, ANNOTATION_STYLE)
      || !labelBoxInsideViewport(labelClient[0], labelClient[1], displayBox, frame.viewport);
    if (anchorOnCanvas && needsDisplayPlacement) {
      const displayedOffset = defaultLabelOffsetLocalMm(frame, evalNodeId, item.localCadPointMm, item.text);
      if (displayedOffset !== FALLBACK_LABEL_OFFSET) {
        const candidateWorld = new THREE.Vector3(
          item.localCadPointMm[0] + displayedOffset[0],
          item.localCadPointMm[1] + displayedOffset[1],
          item.localCadPointMm[2] + displayedOffset[2],
        ).applyMatrix4(h);
        const candidateClient = finite(candidateWorld) ? frameWorldToClientCss(frame, candidateWorld) : null;
        if (candidateClient) {
          labelWorld = candidateWorld;
          labelClient = candidateClient;
        }
      }
    }
    if (!labelClient) {
      hidden.push(hiddenOf(item, 'behind-camera'));
      continue;
    }
    const anchorRay = frameRayThroughPoint(frame, anchorWorld);
    if (!anchorRay) {
      hidden.push(hiddenOf(item, 'behind-camera'));
      continue;
    }
    const kind = item.entityId ? entityKindAndToken(item.entityId)?.kind : undefined;
    let occlusionLocal = item.localCadPointMm;
    let occlusionWorld = anchorWorld;
    let ray = anchorRay;
    if (item.entityId !== undefined && (kind === 'face' || kind === 'edge')) {
      const snapped = host.snapAnchorToMesh?.(evalNodeId, item.localCadPointMm, item.entityId, kind);
      if (snapped && snapped !== item.localCadPointMm && finiteVec(snapped)) {
        const candidateWorld = new THREE.Vector3(snapped[0], snapped[1], snapped[2]).applyMatrix4(h);
        const candidateRay = finite(candidateWorld) ? frameRayThroughPoint(frame, candidateWorld) : null;
        if (candidateRay) {
          occlusionLocal = snapped;
          occlusionWorld = candidateWorld;
          ray = candidateRay;
        }
      }
    }
    const anchorDepthM = occlusionWorld.clone().sub(ray.origin).dot(ray.direction);
    const surfaceHit: SurfaceHit | null = host.nearestVisibleSurfaceHit
      ? host.nearestVisibleSurfaceHit(ray)
      : (() => {
          const point = host.nearestVisibleSurface(ray);
          return point ? { point, nodeId: null, entityId: null } : null;
        })();
    let surfaceDepthM: number | null = null;
    if (surfaceHit) {
      surfaceDepthM = surfaceHit.point.clone().sub(ray.origin).dot(ray.direction);
      if (anchorDepthM - surfaceDepthM > ANNOTATION_SAME_DEPTH_TOLERANCE_M) {
        let ownEdgeMismatch = false;
        if (kind === 'edge' && item.entityId !== undefined && surfaceHit.nodeId === evalNodeId && host.isOwnEdgeMeshPoint) {
          const inverse = h.clone().invert();
          const determinant = inverse.determinant();
          if (Number.isFinite(determinant) && Math.abs(determinant) > 1e-30) {
            const local = surfaceHit.point.clone().applyMatrix4(inverse);
            let facePlaneDistanceMm: number | null = null;
            if (surfaceHit.normal) {
              const planeDistanceM = Math.abs(occlusionWorld.clone().sub(surfaceHit.point).dot(surfaceHit.normal));
              if (Number.isFinite(planeDistanceM)) facePlaneDistanceMm = planeDistanceM * 1000;
            }
            ownEdgeMismatch = host.isOwnEdgeMeshPoint(
              evalNodeId,
              item.entityId,
              surfaceHit.entityId,
              occlusionLocal,
              [local.x, local.y, local.z],
              facePlaneDistanceMm,
            );
          }
        }
        if (!ownEdgeMismatch) {
          hidden.push(hiddenOf(item, 'occluded'));
          continue;
        }
      }
    }
    const originCss = frame.viewport.originCss;
    visible.push(Object.freeze({
      id: item.id,
      text: item.text,
      occurrenceKey: item.occurrenceKey,
      nodeId: evalNodeId,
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
      labelBox: labelLayoutFor(item),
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

/** The annotations of one viewport and their latest same-frame snapshot.  Annotation changes only mark the pending
 * list and request one frame; evaluation happens in `onFramePresented` with that frame's poses, camera and the state
 * the render used, so a snapshot can never mix two frames.  An empty list clears the snapshot at once and publishes
 * nothing on later frames. */
export type AnnotationLayerChangeReason = 'frame' | 'list';

export class AnnotationLayer {
  private items: readonly AnnotationItem[] = Object.freeze([]);
  private snapshotValue: AnnotationSnapshot = EMPTY_ANNOTATION_SNAPSHOT;
  private readonly listeners = new Set<(snapshot: AnnotationSnapshot, reason: AnnotationLayerChangeReason) => void>();
  private readonly unsubscribe: () => void;
  private disposed = false;

  constructor(private readonly host: AnnotationLayerHost) {
    this.unsubscribe = host.onFramePresented((frame) => {
      if (this.disposed) return;
      this.evaluate(frame ?? host.presentedFrame());
    });
  }

  setAnnotations(items: readonly AnnotationItem[]): void {
    if (this.disposed) return;
    this.items = Object.freeze([...items]);
    if (this.items.length === 0) {
      this.clearSnapshot();
      this.host.requestFrame();
      return;
    }
    this.host.requestFrame();
  }

  /** Re-evaluate the current list on the next presented frame (e.g. after an edit). */
  rebuild(): void {
    if (this.disposed) return;
    if (this.items.length === 0) {
      this.clearSnapshot();
      this.host.requestFrame();
      return;
    }
    this.host.requestFrame();
  }

  snapshot(): AnnotationSnapshot {
    return this.snapshotValue;
  }

  subscribe(listener: (snapshot: AnnotationSnapshot, reason: AnnotationLayerChangeReason) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe();
    this.listeners.clear();
  }

  private evaluate(frame: PresentedFrame | null): void {
    if (this.disposed || this.items.length === 0) return;
    this.snapshotValue = evaluateAnnotations(this.items, frame, this.host);
    for (const listener of [...this.listeners]) listener(this.snapshotValue, 'frame');
  }

  private clearSnapshot(): void {
    const prior = this.snapshotValue;
    this.snapshotValue = EMPTY_ANNOTATION_SNAPSHOT;
    if (prior.visible.length > 0 || prior.hidden.length > 0 || prior.frame !== null) {
      for (const listener of [...this.listeners]) listener(this.snapshotValue, 'list');
    }
  }
}
