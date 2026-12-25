import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';

import type { InspectionHit } from '../lib/inspection-contracts';
import { applyOrthographic } from './camera-projection';
import { cadPointToGltf } from './cad-three';
import { snapAnchorToEntityMesh } from './annotation-snap';
import { displayMatrix, type Vec3Mm } from './explode-pose';
import { frameIdentity, frameLocalCadToWorld, frameWorldToClientCss, type PresentedFrame } from './presented-frame';
import {
  ANNOTATION_STYLE,
  AnnotationLayer,
  EMPTY_ANNOTATION_SNAPSHOT,
  createAnnotationItem,
  defaultLabelOffsetLocalMm,
  evaluateAnnotations,
  expandAnnotationTabs,
  frameRayThroughPoint,
  hitStillCurrent,
  layoutAnnotationLabel,
  resolveAnnotationBinding,
  withAnnotationText,
  type AnnotationItem,
  type AnnotationLayerHost,
  type SurfaceHit,
} from './annotation-layer';
import type { EntitySidecar } from './scene2';

const NODE = 'node/pair/lid';
const OCCURRENCE = 'occ/pair/lid';
const LOCAL: Vec3Mm = [10, 20, 30];
const SHA_A = `sha256:${'a'.repeat(64)}`;
const SHA_B = `sha256:${'b'.repeat(64)}`;
const ROOT_ROTATION = Math.PI / 2;

function modelRoot(): THREE.Matrix4 {
  const root = new THREE.Object3D();
  root.rotation.x = ROOT_ROTATION;
  root.updateMatrixWorld(true);
  return root.matrixWorld.clone();
}

function binding(bindingId: string | null): PresentedFrame['binding'] {
  return {
    session: {
      serverInstanceId: 'server-a', workspaceId: 'w', notebookKey: 'pair.py',
      activationEpoch: 1, kernelEpoch: 1, modelPublishId: 1,
    },
    bindingId,
    bindingStatus: 'ready',
  };
}

type FrameOptions = {
  projection?: 'perspective' | 'orthographic';
  clip?: 'webgl' | 'webgpu';
  offsetMm?: Vec3Mm;
  binding?: PresentedFrame['binding'];
  poseRevision?: number;
  sceneGeneration?: number;
  frameId?: number;
  cameraPosition?: THREE.Vector3;
  cameraTarget?: THREE.Vector3;
  near?: number;
  far?: number;
  viewport?: PresentedFrame['viewport'];
};

function makeFrame(options: FrameOptions = {}): PresentedFrame {
  const projection = options.projection ?? 'perspective';
  const clip = options.clip ?? 'webgl';
  const position = options.cameraPosition ?? new THREE.Vector3(0, 0, 1);
  const target = options.cameraTarget ?? new THREE.Vector3(0, 0, 0);
  const camera = new THREE.PerspectiveCamera(45, 800 / 600, options.near ?? 0.01, options.far ?? 100);
  if (clip === 'webgpu') camera.coordinateSystem = THREE.WebGPUCoordinateSystem;
  camera.position.copy(position);
  camera.up.set(0, 1, 0);
  camera.lookAt(target);
  camera.updateMatrixWorld(true);
  if (projection === 'orthographic') applyOrthographic(camera, position.distanceTo(target));
  else camera.updateProjectionMatrix();

  const assembled = new THREE.Matrix4();
  const display = displayMatrix(assembled, options.offsetMm ?? [0, 0, 0]);
  const poseRevision = options.poseRevision ?? 3;
  const frameBinding = options.binding === undefined ? binding('server-a:1.1.1') : options.binding;
  return {
    viewportGeneration: 1,
    frameId: options.frameId ?? 1,
    backend: 'WebGL2',
    binding: frameBinding,
    sceneGeneration: options.sceneGeneration ?? 1,
    poseRevision,
    root: [...modelRoot().elements],
    poses: new Map([[NODE, { assembled: [...assembled.elements], display: [...display.elements] }]]),
    explode: null,
    camera: {
      projection,
      position: [position.x, position.y, position.z],
      target: [target.x, target.y, target.z],
      up: [0, 1, 0],
      fovDeg: camera.fov,
      near: camera.near,
      far: camera.far,
      matrixWorld: [...camera.matrixWorld.elements],
      viewMatrix: [...camera.matrixWorldInverse.elements],
      projectionMatrix: [...camera.projectionMatrix.elements],
      clipDepth: clip === 'webgpu' ? 'zero-to-one' : 'minus-one-to-one',
    },
    viewport: options.viewport ?? { originCss: [120, 80], widthCss: 800, heightCss: 600, pixelRatio: 2, drawingBuffer: [1600, 1200] },
  };
}

function makeHit(local: Vec3Mm = LOCAL, world: Vec3Mm = [0.01, 0.02, 0.03], extra: Partial<InspectionHit> = {}): InspectionHit {
  return {
    nodeId: NODE,
    occurrenceKey: OCCURRENCE,
    definitionBindingKey: 'def/cube@k',
    kind: 'face',
    entityId: 'entity/cube/face/f-3',
    topologyToken: 'f-3',
    bindingId: 'server-a:1.1.1',
    sceneGeneration: 1,
    poseRevision: 3,
    worldPointM: world,
    localCadPointMm: local,
    assembledCadPointMm: local,
    ...extra,
  };
}

function host(options: {
  frame: PresentedFrame | null;
  keeps?: boolean;
  occurrence?: string | null;
  surface?: (ray: THREE.Ray) => THREE.Vector3 | null;
  hit?: (ray: THREE.Ray) => SurfaceHit | null;
  ownEdgePoint?: AnnotationLayerHost['isOwnEdgeMeshPoint'];
  clip?: { nodeId: string; revision: number; poseRevision: number } | null;
  revision?: { status: 'verified' | 'unverifiable'; modelRevision: string | null } | null;
  resolve?: (occurrenceKey: string) => string | null;
  definitionBindingKey?: string;
  restoreAllowed?: boolean;
  restoreGate?: (frameBindingId: string | null) => boolean;
  snap?: AnnotationLayerHost['snapAnchorToMesh'];
}): Pick<AnnotationLayerHost, 'keepsPoint' | 'nearestVisibleSurface' | 'nodeOccurrence' | 'getSectionClip' | 'restoreGate'> &
  Partial<Pick<AnnotationLayerHost, 'modelRevision' | 'nodeIdForOccurrence' | 'prepareSurfaceQueries' | 'snapAnchorToMesh' | 'nearestVisibleSurfaceHit' | 'isOwnEdgeMeshPoint'>> {
  return {
    keepsPoint: () => options.keeps ?? true,
    nearestVisibleSurface: (ray) => options.surface?.(ray) ?? options.hit?.(ray)?.point ?? null,
    restoreGate: options.restoreGate ?? (() => options.restoreAllowed === true),
    ...(options.hit ? { nearestVisibleSurfaceHit: options.hit } : {}),
    ...(options.ownEdgePoint ? { isOwnEdgeMeshPoint: options.ownEdgePoint } : {}),
    ...(options.snap ? { snapAnchorToMesh: options.snap } : {}),
    ...(options.revision !== undefined ? { modelRevision: () => options.revision ?? null } : {}),
    ...(options.resolve ? { nodeIdForOccurrence: options.resolve } : {}),
    nodeOccurrence: () => (options.occurrence === null
      ? null
      : { occurrenceKey: options.occurrence ?? OCCURRENCE, definitionBindingKey: options.definitionBindingKey ?? 'def/cube@k' }),
    getSectionClip: () => options.clip ?? null,
  };
}

function item(local: Vec3Mm = LOCAL, text = 'check this hole', frame: PresentedFrame = makeFrame(), revision?: string): AnnotationItem {
  const created = createAnnotationItem(makeHit(local), 'a1', text, frame, revision);
  if (!created) throw new Error('test annotation was not created');
  return created;
}

describe('annotation creation and text', () => {
  it('creates an annotation from a shared hit, trimming text and keeping the anchor identity', () => {
    const frame = makeFrame();
    const created = createAnnotationItem(makeHit(), 'note-1', '  检查此孔  ', frame)!;
    expect(created.text).toBe('检查此孔');
    expect(created.nodeId).toBe(NODE);
    expect(created.occurrenceKey).toBe(OCCURRENCE);
    expect(created.definitionBindingKey).toBe('def/cube@k');
    expect(created.entityId).toBe('entity/cube/face/f-3');
    expect(created.topologyToken).toBe('f-3');
    expect(created.bindingId).toBe('server-a:1.1.1');
    expect(created.localCadPointMm).toEqual([10, 20, 30]);
    expect(created.anchor_world_mm_at_save).toEqual([10, 20, 30]);
    expect(created.poseRevision).toBe(3);
    expect(created.label_offset_local_mm.every(Number.isFinite)).toBe(true);
    expect(Math.hypot(...created.label_offset_local_mm)).toBeGreaterThan(0);
  });

  it('refuses empty or blank text, on create and on edit', () => {
    const frame = makeFrame();
    expect(createAnnotationItem(makeHit(), 'note-1', '', frame)).toBeNull();
    expect(createAnnotationItem(makeHit(), 'note-1', '   \n\t ', frame)).toBeNull();
    const created = item();
    expect(withAnnotationText(created, '   ')).toBeNull();
    const edited = withAnnotationText(created, '  新文字 ')!;
    expect(edited.text).toBe('新文字');
    expect(edited.localCadPointMm).toBe(created.localCadPointMm);
    expect(edited.label_offset_local_mm).toBe(created.label_offset_local_mm);
  });

  it('places the label 60 px right / 40 px up at the anchor depth and keeps it inside the canvas', () => {
    const frame = makeFrame();
    const anchorLocal: Vec3Mm = [0, 0, 0];
    const offset = defaultLabelOffsetLocalMm(frame, NODE, anchorLocal, '检查此孔');
    const h = frameLocalCadToWorld(frame, NODE)!;
    const labelWorld = new THREE.Vector3(...offset).applyMatrix4(h);
    const anchorClient = frameWorldToClientCss(frame, new THREE.Vector3(...anchorLocal).applyMatrix4(h))!;
    const labelClient = frameWorldToClientCss(frame, labelWorld)!;
    expect(labelClient[0] - anchorClient[0]).toBeCloseTo(60, 6);
    expect(labelClient[1] - anchorClient[1]).toBeCloseTo(-40, 6);

    const narrow: PresentedFrame = {
      ...frame,
      viewport: { originCss: [120, 80], widthCss: 300, heightCss: 200, pixelRatio: 1, drawingBuffer: [300, 200] },
    };
    const longText = '这是一个很长很长的批注文字用于检查标签是否被限制在画布内';
    const box = layoutAnnotationLabel(longText, ANNOTATION_STYLE);
    expect(box.widthPx).toBeLessThanOrEqual(224);
    expect(box.lines.length).toBeGreaterThan(1);
    const clamped = defaultLabelOffsetLocalMm(narrow, NODE, anchorLocal, longText);
    const clampedClient = frameWorldToClientCss(narrow, new THREE.Vector3(...clamped).applyMatrix4(h))!;
    const cx = clampedClient[0] - 120;
    const cy = clampedClient[1] - 80;
    expect(cx - box.widthPx / 2).toBeGreaterThanOrEqual(4 - 1e-6);
    expect(cx + box.widthPx / 2).toBeLessThanOrEqual(300 - 4 + 1e-6);
    expect(cy - box.heightPx / 2).toBeGreaterThanOrEqual(4 - 1e-6);
    expect(cy + box.heightPx / 2).toBeLessThanOrEqual(200 - 4 + 1e-6);
  });

  it('moves a multi-line label out far enough to leave the arrowhead and leader outside the box', () => {
    const frame = makeFrame();
    const anchorLocal: Vec3Mm = [0, 0, 0];
    const line = '批注文字内容检查五行的边界';
    const text = Array.from({ length: 5 }, () => line).join('\n');
    const box = layoutAnnotationLabel(text, ANNOTATION_STYLE);
    expect(box.widthPx).toBe(170);
    expect(box.heightPx).toBe(86);
    const offset = defaultLabelOffsetLocalMm(frame, NODE, anchorLocal, text);
    const h = frameLocalCadToWorld(frame, NODE)!;
    const labelWorld = new THREE.Vector3(...offset).applyMatrix4(h);
    const anchorClient = frameWorldToClientCss(frame, new THREE.Vector3(...anchorLocal).applyMatrix4(h))!;
    const labelClient = frameWorldToClientCss(frame, labelWorld)!;
    const dx = labelClient[0] - anchorClient[0];
    const dy = labelClient[1] - anchorClient[1];
    // Box half extents 85 x 43; the 20 px clearance (arrow 8 + leader 12) pushes the center to (105, -63).
    expect(dx).toBeCloseTo(105, 6);
    expect(dy).toBeCloseTo(-63, 6);
    const clearance = ANNOTATION_STYLE.arrowLengthPx + 12;
    expect(dx - box.widthPx / 2).toBeGreaterThanOrEqual(clearance - 1e-6);
    expect(-dy - box.heightPx / 2).toBeGreaterThanOrEqual(clearance - 1e-6);
  });

  it('refreshes the label offset only when the anchor is visible and the new box would cover the arrow', () => {
    const frame = makeFrame();
    const created = item([0, 0, 0], '短批注', frame);
    const text = Array.from({ length: 5 }, () => '批注文字内容检查五行的边界').join('\n');
    const edited = withAnnotationText(created, text, frame, true)!;
    expect(edited.label_offset_local_mm).toEqual(defaultLabelOffsetLocalMm(frame, NODE, [0, 0, 0], text));
    expect(edited.label_offset_local_mm).not.toEqual(created.label_offset_local_mm);
    // Off-screen / occluded anchors (anchorVisible false) keep the saved offset even when the text grows.
    const hidden = withAnnotationText(created, text, frame, false)!;
    expect(hidden.label_offset_local_mm).toEqual(created.label_offset_local_mm);
    // A visible short edit whose box still clears the arrow also keeps the saved offset.
    const shortEdit = withAnnotationText(created, '新文字', frame, true)!;
    expect(shortEdit.label_offset_local_mm).toEqual(created.label_offset_local_mm);
    const noFrame = withAnnotationText(created, '新文字')!;
    expect(noFrame.label_offset_local_mm).toEqual(created.label_offset_local_mm);
    // Zoomed far out, the old box also fails at the current camera: an edit must not amplify the offset for when the
    // camera returns to the original framing.
    const zoomedOut = makeFrame({ cameraPosition: new THREE.Vector3(0, 0, 5) });
    const zoomEdit = withAnnotationText(created, '短批注改', zoomedOut, true)!;
    expect(zoomEdit.label_offset_local_mm).toEqual(created.label_offset_local_mm);
  });

  it('preserves the label offset when a visible anchor off to the side is edited without covering the arrow', () => {
    const frame = makeFrame({ cameraPosition: new THREE.Vector3(0.28, 0, 1) });
    const created = item([0, 0, 0], '短批注', frame);
    const labelWorld = (entry: AnnotationItem) => {
      const h = frameLocalCadToWorld(frame, NODE)!;
      return new THREE.Vector3(
        entry.localCadPointMm[0] + entry.label_offset_local_mm[0],
        entry.localCadPointMm[1] + entry.label_offset_local_mm[1],
        entry.localCadPointMm[2] + entry.label_offset_local_mm[2],
      ).applyMatrix4(h);
    };
    const anchorWorld = new THREE.Vector3(0, 0, 0).applyMatrix4(frameLocalCadToWorld(frame, NODE)!);
    const anchorCss = frameWorldToClientCss(frame, anchorWorld)!;
    const labelCss = frameWorldToClientCss(frame, labelWorld(created))!;
    const box = layoutAnnotationLabel('短批注改', ANNOTATION_STYLE);
    const dx = labelCss[0] - anchorCss[0];
    const dy = labelCss[1] - anchorCss[1];
    const clearance = ANNOTATION_STYLE.arrowLengthPx + 12;
    const clears = dx + box.widthPx / 2 <= -clearance || dx - box.widthPx / 2 >= clearance
      || dy + box.heightPx / 2 <= -clearance || dy - box.heightPx / 2 >= clearance;
    expect(clears).toBe(true);
    const edited = withAnnotationText(created, '短批注改', frame, true)!;
    expect(edited.label_offset_local_mm).toEqual(created.label_offset_local_mm);
  });

  it('recomputes a near-right-edge label so the full edited text (M8) stays inside the canvas', () => {
    const frame = makeFrame();
    const anchor: Vec3Mm = [420, 0, 0];
    const full = '支架定位孔及紧固螺栓直径 M8';
    const created = item(anchor, '短批注', frame);
    const edited = withAnnotationText(created, full, frame, true)!;
    expect(edited.label_offset_local_mm).toEqual(defaultLabelOffsetLocalMm(frame, NODE, anchor, full));
    const h = frameLocalCadToWorld(frame, NODE)!;
    const anchorWorld = new THREE.Vector3(...anchor).applyMatrix4(h);
    const labelWorld = new THREE.Vector3(
      anchor[0] + edited.label_offset_local_mm[0],
      anchor[1] + edited.label_offset_local_mm[1],
      anchor[2] + edited.label_offset_local_mm[2],
    ).applyMatrix4(h);
    const labelClient = frameWorldToClientCss(frame, labelWorld)!;
    const box = layoutAnnotationLabel(full, ANNOTATION_STYLE);
    const margin = 4;
    expect(labelClient[0] - box.widthPx / 2).toBeGreaterThanOrEqual(frame.viewport.originCss[0] + margin - 1e-6);
    expect(labelClient[0] + box.widthPx / 2).toBeLessThanOrEqual(frame.viewport.originCss[0] + frame.viewport.widthCss - margin + 1e-6);
    expect(labelClient[1] - box.heightPx / 2).toBeGreaterThanOrEqual(frame.viewport.originCss[1] + margin - 1e-6);
    expect(labelClient[1] + box.heightPx / 2).toBeLessThanOrEqual(frame.viewport.originCss[1] + frame.viewport.heightCss - margin + 1e-6);
    // Creation with the full text already lands inside the canvas too.
    const fresh = createAnnotationItem(makeHit(anchor, [0, 0, 0]), 'fresh', full, frame)!;
    expect(fresh.label_offset_local_mm).toEqual(edited.label_offset_local_mm);
  });

  it('does not move the label when editing with the anchor projected off the canvas', () => {
    const frame = makeFrame();
    const anchor: Vec3Mm = [1000, 0, 0];
    const created = item(anchor, '短批注', frame);
    const anchorClient = frameWorldToClientCss(frame, new THREE.Vector3(...anchor).applyMatrix4(frameLocalCadToWorld(frame, NODE)!))!;
    expect(anchorClient[0]).toBeGreaterThan(frame.viewport.originCss[0] + frame.viewport.widthCss);
    const edited = withAnnotationText(created, Array.from({ length: 5 }, () => '批注文字内容检查五行的边界').join('\n'), frame, true)!;
    expect(edited.label_offset_local_mm).toEqual(created.label_offset_local_mm);
  });

  it('expands tabs deterministically before measuring, wrapping and freezing the snapshot lines', () => {
    const raw = '孔径\t\t\tM8';
    const box = layoutAnnotationLabel(raw, ANNOTATION_STYLE);
    expect(box.lines).toEqual([expandAnnotationTabs(raw)]);
    expect(box.lines[0]).not.toContain('\t');
    expect(box.lines[0].endsWith('M8')).toBe(true);
    expect(expandAnnotationTabs('ab\tcd')).toBe('ab  cd');
  });

  it('avoids the arrow on screen after an off-screen edit without rewriting the saved local offset', () => {
    const frame = makeFrame();
    const created = item([0, 0, 0], '短批注', frame);
    const fiveLines = Array.from({ length: 5 }, () => '确认紧固螺栓位置并复核孔距').join('\n');
    // Edit while the anchor is off-screen/occluded: the saved local offset is preserved.
    const edited = withAnnotationText(created, fiveLines, frame, false)!;
    expect(edited.label_offset_local_mm).toEqual(created.label_offset_local_mm);
    const anchor = new THREE.Vector3(0, 0, 0);
    // While occluded the annotation stays hidden; once visible again the display position must avoid the arrow.
    const occluded = evaluateAnnotations([edited], frame, host({
      frame,
      surface: (ray) => anchor.clone().addScaledVector(ray.direction, -2e-6),
    }));
    expect(occluded.hidden[0].reason).toBe('occluded');
    const snapshot = evaluateAnnotations([edited], frame, host({ frame, surface: () => anchor.clone() }));
    expect(snapshot.visible).toHaveLength(1);
    const visible = snapshot.visible[0];
    expect(visible.label_offset_local_mm).toEqual(edited.label_offset_local_mm);
    const box = layoutAnnotationLabel(fiveLines, ANNOTATION_STYLE);
    const dx = visible.labelClientCss[0] - visible.anchorClientCss[0];
    const dy = visible.labelClientCss[1] - visible.anchorClientCss[1];
    const clearance = ANNOTATION_STYLE.arrowLengthPx + 12;
    const clears = dx + box.widthPx / 2 <= -clearance || dx - box.widthPx / 2 >= clearance
      || dy + box.heightPx / 2 <= -clearance || dy - box.heightPx / 2 >= clearance;
    expect(clears).toBe(true);
    // The displayed world position follows the avoided placement, not the raw saved offset.
    const h = frameLocalCadToWorld(frame, NODE)!;
    const rawLabelWorld = new THREE.Vector3(
      edited.localCadPointMm[0] + edited.label_offset_local_mm[0],
      edited.localCadPointMm[1] + edited.label_offset_local_mm[1],
      edited.localCadPointMm[2] + edited.label_offset_local_mm[2],
    ).applyMatrix4(h);
    expect(new THREE.Vector3(...visible.labelWorldM).distanceTo(rawLabelWorld)).toBeGreaterThan(1e-6);
  });

  it('recomputes a display placement when the anchor is visible but the saved label point lands behind a close camera', () => {
    const creation = makeFrame();
    const created = item([0, 0, 0], '顶面', creation);
    const offset = new THREE.Vector3(...created.label_offset_local_mm);
    const unit = offset.clone().normalize();
    // Put the camera 0.457 mm from the anchor looking away from the saved label direction, so the label point using
    // the saved offset is behind the camera while the anchor is in front and on canvas.
    const nearFrame = makeFrame({
      cameraPosition: unit.clone().multiplyScalar(0.000457),
      cameraTarget: new THREE.Vector3(0, 0, 0),
      near: 0.0001,
    });
    const h = frameLocalCadToWorld(nearFrame, NODE)!;
    const anchorWorld = new THREE.Vector3(0, 0, 0).applyMatrix4(h);
    const anchorClient = frameWorldToClientCss(nearFrame, anchorWorld)!;
    expect(anchorClient).not.toBeNull();
    const rawLabelWorld = new THREE.Vector3(...created.label_offset_local_mm).applyMatrix4(h);
    expect(frameWorldToClientCss(nearFrame, rawLabelWorld)).toBeNull();
    const surface = (ray: THREE.Ray) => anchorWorld.clone().addScaledVector(ray.direction, -2e-6);
    expect(evaluateAnnotations([created], nearFrame, host({ frame: nearFrame, surface })).hidden[0].reason).toBe('occluded');
    const snapshot = evaluateAnnotations([created], nearFrame, host({ frame: nearFrame, surface: () => anchorWorld.clone() }));
    expect(snapshot.hidden).toEqual([]);
    expect(snapshot.visible).toHaveLength(1);
    const visible = snapshot.visible[0];
    expect(visible.label_offset_local_mm).toEqual(created.label_offset_local_mm);
    expect(visible.labelClientCss[0]).toBeGreaterThanOrEqual(nearFrame.viewport.originCss[0]);
    expect(visible.labelClientCss[1]).toBeGreaterThanOrEqual(nearFrame.viewport.originCss[1]);
    // Anchor behind the camera still hides the annotation.
    const behindFrame = makeFrame({ cameraPosition: new THREE.Vector3(0, 0, 0.0001), cameraTarget: new THREE.Vector3(0, 0, 1), near: 0.00001 });
    expect(evaluateAnnotations([created], behindFrame, host({ frame: behindFrame })).hidden[0].reason).toBe('behind-camera');
  });

  it('falls back without a frame and lays out wrapped label lines deterministically', () => {
    expect(defaultLabelOffsetLocalMm(null, NODE, LOCAL, 'x')).toEqual([6, 6, 0]);
    const box = layoutAnnotationLabel('line one\n第二行 second line', ANNOTATION_STYLE);
    expect(box.lines[0]).toBe('line one');
    expect(box.lines.length).toBeGreaterThanOrEqual(2);
    expect(box.widthPx).toBeGreaterThan(0);
    expect(box.heightPx).toBe(box.lines.length * box.lineHeightPx + 2 * (box.paddingYPx + box.borderPx));
  });

  it('measures label widths with Canvas2D measureText (wide glyphs) and falls back to an estimate without a canvas', () => {
    const estimate = layoutAnnotationLabel('WWWWWWWWWW', ANNOTATION_STYLE);
    expect(estimate.widthPx).toBeLessThanOrEqual(224);
    const fonts: string[] = [];
    const context = {
      font: '',
      measureText: (text: string) => {
        fonts.push(text);
        return { width: Array.from(text).length * 10.8 };
      },
    };
    const originalDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = {
      createElement: () => ({ getContext: () => context }),
    };
    try {
      const measured = layoutAnnotationLabel('WWWWWWWWWW', ANNOTATION_STYLE);
      expect(measured.lines).toEqual(['WWWWWWWWWW']);
      expect(measured.widthPx).toBe(Math.ceil(108 + 2 * (measured.paddingXPx + measured.borderPx)));
      expect(measured.widthPx).toBeGreaterThan(estimate.widthPx);
      expect(context.font).toContain('12px');
      expect(fonts.length).toBeGreaterThan(0);
      const wrapped = layoutAnnotationLabel('W'.repeat(30), ANNOTATION_STYLE);
      expect(wrapped.lines.length).toBeGreaterThan(1);
      expect(wrapped.widthPx).toBeLessThanOrEqual(224);
    } finally {
      if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = originalDocument;
    }
  });

  it('computes the label offset from the click frame, not from a later camera before saving', () => {
    const clickFrame = makeFrame({ cameraPosition: new THREE.Vector3(0, 0, 1) });
    const laterFrame = makeFrame({ cameraPosition: new THREE.Vector3(0.6, 0.4, 0.9) });
    const fromClick = createAnnotationItem(makeHit(), 'a1', 'note text', clickFrame)!;
    expect(fromClick.label_offset_local_mm).toEqual(defaultLabelOffsetLocalMm(clickFrame, NODE, LOCAL, 'note text'));
    expect(fromClick.label_offset_local_mm).not.toEqual(defaultLabelOffsetLocalMm(laterFrame, NODE, LOCAL, 'note text'));
    // The saved local offset is re-applied through whichever pose/camera is current later.
    const snapshot = evaluateAnnotations([fromClick], laterFrame, host({
      frame: laterFrame,
      surface: () => {
        const h = frameLocalCadToWorld(laterFrame, NODE)!;
        return new THREE.Vector3(...fromClick.localCadPointMm).applyMatrix4(h);
      },
    }));
    expect(snapshot.visible).toHaveLength(1);
    expect(snapshot.visible[0].label_offset_local_mm).toEqual(fromClick.label_offset_local_mm);
  });

  it('invalidates a draft hit when the scene or binding changed', () => {
    const hit = makeHit();
    expect(hitStillCurrent(hit, { isHitCurrent: () => true, currentBindingId: 'server-a:1.1.1' })).toBe(true);
    expect(hitStillCurrent(hit, { isHitCurrent: () => false, currentBindingId: 'server-a:1.1.1' })).toBe(false);
    expect(hitStillCurrent(hit, { isHitCurrent: () => true, currentBindingId: 'server-a:1.1.2' })).toBe(false);
    expect(hitStillCurrent({ ...hit, bindingId: null }, { isHitCurrent: () => true, currentBindingId: null })).toBe(true);
  });
});

describe('same-frame visibility', () => {
  it('projects a visible annotation to the same client CSS pixels as the presented frame', () => {
    const frame = makeFrame({ cameraPosition: new THREE.Vector3(0, 0, 5), cameraTarget: new THREE.Vector3() });
    const created = item(LOCAL, 'check this hole', frame);
    const h = frameLocalCadToWorld(frame, NODE)!;
    const anchor = new THREE.Vector3(...created.localCadPointMm).applyMatrix4(h);
    const label = new THREE.Vector3(
      created.localCadPointMm[0] + created.label_offset_local_mm[0],
      created.localCadPointMm[1] + created.label_offset_local_mm[1],
      created.localCadPointMm[2] + created.label_offset_local_mm[2],
    ).applyMatrix4(h);
    const snapshot = evaluateAnnotations([created], frame, host({ frame, surface: () => anchor.clone() }));
    expect(snapshot.frame).toEqual(frameIdentity(frame));
    expect(snapshot.hidden).toEqual([]);
    expect(snapshot.visible).toHaveLength(1);
    const visible = snapshot.visible[0];
    const expectedAnchor = frameWorldToClientCss(frame, anchor)!;
    const expectedLabel = frameWorldToClientCss(frame, label)!;
    expect(visible.anchorClientCss[0]).toBeCloseTo(expectedAnchor[0], 9);
    expect(visible.anchorClientCss[1]).toBeCloseTo(expectedAnchor[1], 9);
    expect(visible.anchorCss[0]).toBeCloseTo(expectedAnchor[0] - 120, 9);
    expect(visible.anchorCss[1]).toBeCloseTo(expectedAnchor[1] - 80, 9);
    expect(visible.labelCss[0]).toBeCloseTo(expectedLabel[0] - 120, 9);
    expect(visible.text).toBe('check this hole');
    expect(visible.labelBox.lines.join(' ')).toBe('check this hole');
    expect(snapshot.style).toBe(ANNOTATION_STYLE);
    expect(snapshot.viewport?.widthCss).toBe(800);
    expect(visible.anchorDepthM - visible.surfaceDepthM!).toBeCloseTo(0, 12);
  });

  it.each([
    ['perspective', 'webgl'],
    ['perspective', 'webgpu'],
    ['orthographic', 'webgl'],
    ['orthographic', 'webgpu'],
  ] as const)(
    'applies the 1e-6 m sightline allowance for %s / %s cameras',
    (projection, clip) => {
      const frame = makeFrame({ projection, clip });
      const created = item([0, 0, 0]);
      const anchor = new THREE.Vector3(0, 0, 0);
      for (const [delta, state] of [[0, 'visible'], [0.5e-6, 'visible'], [2e-6, 'occluded']] as const) {
        const snapshot = evaluateAnnotations([created], frame, host({
          frame,
          surface: (ray) => anchor.clone().addScaledVector(ray.direction, -delta),
        }));
        if (state === 'visible') {
          expect(snapshot.visible).toHaveLength(1);
          expect(snapshot.hidden).toEqual([]);
        } else {
          expect(snapshot.visible).toEqual([]);
          expect(snapshot.hidden).toEqual([{ id: created.id, nodeId: NODE, occurrenceKey: OCCURRENCE, reason: 'occluded' }]);
        }
      }
    },
  );

  it('freezes one label layout per annotation item and recomputes it when the text is edited', () => {
    const frame = makeFrame();
    const created = item([0, 0, 0], 'short');
    const first = evaluateAnnotations([created], frame, host({ frame, surface: () => new THREE.Vector3(0, 0, 0) }));
    const second = evaluateAnnotations([created], frame, host({ frame, surface: () => new THREE.Vector3(0, 0, 0) }));
    expect(first.visible[0].labelBox).toBe(second.visible[0].labelBox);
    expect(Object.isFrozen(first.visible[0].labelBox)).toBe(true);
    const edited = withAnnotationText(created, 'a much longer annotation text that wraps')!;
    const third = evaluateAnnotations([edited], frame, host({ frame, surface: () => new THREE.Vector3(0, 0, 0) }));
    expect(third.visible[0].labelBox).not.toBe(first.visible[0].labelBox);
    expect(third.visible[0].labelBox.lines.join(' ')).toContain('longer annotation');
  });

  it('prepares the surface query meshes once per evaluation for every annotation', () => {
    const frame = makeFrame();
    const first = item([0, 0, 0]);
    const second = { ...first, id: 'a2' };
    const prepareSurfaceQueries = vi.fn();
    const snapshot = evaluateAnnotations([first, second], frame, {
      ...host({ frame, surface: () => new THREE.Vector3(0, 0, 0) }),
      prepareSurfaceQueries,
    });
    expect(snapshot.visible).toHaveLength(2);
    expect(prepareSurfaceQueries).toHaveBeenCalledTimes(1);
  });

  it('keeps a valid anchor with no surface in front visible (outline vertices and edges)', () => {
    const frame = makeFrame();
    const created = item([0, 0, 0]);
    const snapshot = evaluateAnnotations([created], frame, host({ frame }));
    expect(snapshot.hidden).toEqual([]);
    expect(snapshot.visible).toHaveLength(1);
    expect(snapshot.visible[0].surfaceDepthM).toBeNull();
  });

  it('snaps face and edge anchors onto their own current mesh for the sightline only (large-radius refinement)', () => {
    const frame = makeFrame();
    const created = item([0, 0, 0]);
    const snap = vi.fn((nodeId: string, _local: Vec3Mm, entityId: string | undefined, kind: 'face' | 'edge'): Vec3Mm => {
      void nodeId; void entityId; void kind;
      // R400 refinement moved the current triangle 0.339 mm toward the camera; the anchor snaps onto it.
      return [0, 0, 0.339];
    });
    const shifted = new THREE.Vector3(0, 0, 0.000339);
    // The saved anchor is at the origin; the refined surface is 0.339 mm closer, far beyond the strict 1e-6 m bound.
    expect(evaluateAnnotations([created], frame, host({ frame, surface: () => shifted.clone() })).hidden[0].reason).toBe('occluded');
    const visible = evaluateAnnotations([created], frame, host({ frame, snap, surface: () => shifted.clone() }));
    expect(visible.hidden).toEqual([]);
    expect(visible.visible).toHaveLength(1);
    expect(snap).toHaveBeenCalledWith(NODE, created.localCadPointMm, 'entity/cube/face/f-3', 'face');
    // The displayed and saved anchors stay at the original local point; only the occlusion sightline uses the snap.
    expect(visible.visible[0].localCadPointMm).toEqual([0, 0, 0]);
    expect(visible.visible[0].anchorWorldM).toEqual([0, 0, 0]);
    expect(visible.visible[0].anchorDepthM - visible.visible[0].surfaceDepthM!).toBeCloseTo(0, 12);

    const edgeHit = makeHit([0, 0, 0], [0, 0, 0], { kind: 'edge', entityId: 'entity/cube/edge/e-5', topologyToken: 'e-5' });
    const edge = createAnnotationItem(edgeHit, 'edge', 'edge note', frame)!;
    const edgeVisible = evaluateAnnotations([edge], frame, host({ frame, snap, surface: () => shifted.clone() }));
    expect(edgeVisible.visible).toHaveLength(1);
    expect(snap).toHaveBeenLastCalledWith(NODE, edge.localCadPointMm, 'entity/cube/edge/e-5', 'edge');

    // A vertex is the same point at every level: no snap query is made and the strict comparison still applies.
    const vertexHit = makeHit([0, 0, 0], [0, 0, 0], { kind: 'vertex', entityId: 'entity/cube/vertex/v-1', topologyToken: 'v-1' });
    const vertex = createAnnotationItem(vertexHit, 'vertex', 'vertex note', frame)!;
    snap.mockClear();
    const vertexHidden = evaluateAnnotations([vertex], frame, host({ frame, snap, surface: () => shifted.clone() }));
    expect(snap).not.toHaveBeenCalled();
    expect(vertexHidden.hidden[0].reason).toBe('occluded');
  });

  it('pulls a coarse-mesh face anchor onto the refined triangle plane (0.339 mm) and keeps the strict 1e-6 m check', () => {
    const frame = makeFrame();
    const created = item([0, 0, 0]);
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    const corners: Vec3Mm[] = [[-10, -10, 0.339], [10, -10, 0.339], [-10, 10, 0.339]];
    const values: number[] = [];
    for (const corner of corners) values.push(...cadPointToGltf(corner).toArray());
    mesh.geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(values), 3));
    mesh.geometry.setIndex([0, 1, 2]);
    mesh.name = 'cad-faces';
    const node = new THREE.Group();
    node.add(mesh);
    node.updateMatrixWorld(true);
    const sidecar: EntitySidecar = {
      schema_version: '2.0', definition_id: 'cube', geometry_asset_id: '', edge_asset_id: '', entities: [],
      face_groups: [{ entity_id: 'entity/cube/face/f-3', first_index: 0, index_count: 3 }], edge_groups: [],
    };
    const h = frameLocalCadToWorld(frame, NODE)!;
    const refined = new THREE.Vector3(0, 0, 0.339).applyMatrix4(h);
    expect(refined.x).toBeCloseTo(0, 12);
    expect(refined.y).toBeCloseTo(0, 12);
    expect(refined.z).toBeCloseTo(0.000339, 9);
    // The refined triangle is now 0.339 mm closer to the camera than the saved coarse anchor.
    const surface = (ray: THREE.Ray): THREE.Vector3 | null => {
      if (Math.abs(ray.direction.z) < 1e-12) return null;
      const t = (refined.z - ray.origin.z) / ray.direction.z;
      return t >= 0 ? ray.origin.clone().addScaledVector(ray.direction, t) : null;
    };
    expect(evaluateAnnotations([created], frame, host({ frame, surface })).hidden[0].reason).toBe('occluded');
    const snap: NonNullable<AnnotationLayerHost['snapAnchorToMesh']> = (nodeId, anchorLocalCadMm, entityId, kind) =>
      snapAnchorToEntityMesh({
        nodeObject: node, nodeId, sidecar, kind, entityId: entityId ?? '', anchorLocalCadMm,
      });
    const visible = evaluateAnnotations([created], frame, host({ frame, surface, snap }));
    expect(visible.hidden).toEqual([]);
    expect(visible.visible).toHaveLength(1);
    expect(visible.visible[0].localCadPointMm).toEqual([0, 0, 0]);
    expect(visible.visible[0].anchorWorldM).toEqual([0, 0, 0]);
  });

  it('hides a face anchor past the silhouette even on the same entity (small cylinder, no same-node exemption)', () => {
    const frame = makeFrame();
    const created = item([0, 0, 0]);
    const anchor = new THREE.Vector3(0, 0, 0);
    const closer = (deltaM: number) => (ray: THREE.Ray) => anchor.clone().addScaledVector(ray.direction, -deltaM);
    const visible = (deltaM: number, snap?: AnnotationLayerHost['snapAnchorToMesh']) =>
      evaluateAnnotations([created], frame, host({ frame, surface: closer(deltaM), snap })).visible.length;
    // R1 cylinder rotated 5 degrees past the silhouette: a nearer facet of the same part hides the anchor by > 1e-6 m.
    expect(visible(5e-5)).toBe(0);
    expect(visible(3e-4)).toBe(0);
    expect(visible(0.5e-6)).toBe(1);
    // Snapping stays on the same face/polyline and never weakens the strict comparison for a real occluder.
    expect(visible(3e-4, () => [0, 0, 0])).toBe(0);
  });

  it('hides back-face vertices and edges of a thin plate (no whole-node exemption)', () => {
    const frame = makeFrame();
    const anchor = new THREE.Vector3(0, 0, 0);
    const topPlate = (ray: THREE.Ray) => anchor.clone().addScaledVector(ray.direction, -3e-4); // 0.3 mm plate thickness
    const vertexHit = makeHit([0, 0, 0], [0, 0, 0], { kind: 'vertex', entityId: 'entity/cube/vertex/v-bottom', topologyToken: 'v-bottom' });
    const edgeHit = makeHit([0, 0, 0], [0, 0, 0], { kind: 'edge', entityId: 'entity/cube/edge/e-bottom', topologyToken: 'e-bottom' });
    const vertex = createAnnotationItem(vertexHit, 'v', 'back vertex', frame)!;
    const edge = createAnnotationItem(edgeHit, 'e', 'back edge', frame)!;
    const snap = vi.fn((_nodeId: string, local: Vec3Mm) => local);
    expect(evaluateAnnotations([vertex], frame, host({ frame, surface: topPlate, snap })).hidden[0].reason).toBe('occluded');
    expect(evaluateAnnotations([edge], frame, host({ frame, surface: topPlate, snap })).hidden[0].reason).toBe('occluded');
  });

  it('excuses a curved edge\'s own adjacent-face chord mismatch but not real occluders or straight edges', () => {
    const frame = makeFrame();
    const edgeHit = makeHit([0, 0, 0], [0, 0, 0], { kind: 'edge', entityId: 'entity/cube/edge/e-5', topologyToken: 'e-5' });
    const edge = createAnnotationItem(edgeHit, 'edge', 'edge note', frame)!;
    const anchor = new THREE.Vector3(0, 0, 0);
    const mismatchHit = (nodeId: string | null) => (ray: THREE.Ray): SurfaceHit => ({
      // Adjacent face is 19.15 µm closer along the ray than the snapped edge polyline point.
      point: anchor.clone().addScaledVector(ray.direction, -19.15e-6),
      nodeId,
      entityId: 'entity/cube/face/adjacent',
      normal: ray.direction.clone(),
    });
    const ownEdge = vi.fn((
      _nodeId: string,
      _entityId: string,
      faceEntityId: string | null,
      _anchor: Vec3Mm,
      local: Vec3Mm,
      facePlaneDistanceMm: number | null,
    ) => {
      expect(faceEntityId).toBe('entity/cube/face/adjacent');
      expect(local[0]).toBeCloseTo(0, 9);
      expect(local[1]).toBeCloseTo(0, 9);
      expect(local[2]).toBeCloseTo(0.01915, 6);
      expect(facePlaneDistanceMm).toBeCloseTo(0.01915, 6);
      return true;
    });
    const visible = evaluateAnnotations([edge], frame, host({ frame, hit: mismatchHit(NODE), ownEdgePoint: ownEdge }));
    expect(visible.hidden).toEqual([]);
    expect(visible.visible).toHaveLength(1);
    expect(ownEdge).toHaveBeenCalledWith(
      NODE, 'entity/cube/edge/e-5', 'entity/cube/face/adjacent', [0, 0, 0], expect.any(Array), expect.any(Number),
    );
    // Outside the curved-edge chord band (or on a straight edge in SceneView) the strict 1 µm test hides it.
    expect(evaluateAnnotations([edge], frame, host({ frame, hit: mismatchHit(NODE), ownEdgePoint: () => false })).hidden[0].reason).toBe('occluded');
    // A different instance is a real occluder even within that distance.
    const otherOwn = vi.fn(() => true);
    expect(evaluateAnnotations([edge], frame, host({ frame, hit: mismatchHit('node/pair/base'), ownEdgePoint: otherOwn })).hidden[0].reason).toBe('occluded');
    expect(otherOwn).not.toHaveBeenCalled();
    // Face anchors never get the edge-face allowance.
    const faceOwn = vi.fn(() => true);
    const face = item([0, 0, 0]);
    expect(evaluateAnnotations([face], frame, host({ frame, hit: mismatchHit(NODE), ownEdgePoint: faceOwn })).hidden[0].reason).toBe('occluded');
    expect(faceOwn).not.toHaveBeenCalled();
  });

  it('builds a view ray through the anchor for both clip depths', () => {
    for (const clip of ['webgl', 'webgpu'] as const) {
      for (const projection of ['perspective', 'orthographic'] as const) {
        const frame = makeFrame({ projection, clip, cameraPosition: new THREE.Vector3(0.2, -0.1, 1), cameraTarget: new THREE.Vector3(0, 0, 0) });
        const anchor = new THREE.Vector3(0.01, 0.02, 0.03);
        const ray = frameRayThroughPoint(frame, anchor)!;
        expect(ray).not.toBeNull();
        expect(Math.abs(ray.direction.length() - 1)).toBeLessThan(1e-12);
        const t = anchor.clone().sub(ray.origin).dot(ray.direction);
        const pointOnRay = ray.origin.clone().addScaledVector(ray.direction, t);
        expect(pointOnRay.distanceTo(anchor)).toBeLessThan(1e-9);
      }
    }
  });

  it('hides annotations with a reason when the frame, instance, section or camera is unavailable', () => {
    const created = item([0, 0, 0]);
    const anchor = new THREE.Vector3(0, 0, 0);

    const noBinding = makeFrame({ binding: null });
    expect(evaluateAnnotations([created], noBinding, host({ frame: noBinding, surface: () => anchor.clone() }))).toMatchObject({
      visible: [],
      hidden: [{ id: 'a1', reason: 'unavailable' }],
    });

    const frame = makeFrame();
    expect(evaluateAnnotations([created], frame, host({ frame, occurrence: 'occ/other', surface: () => anchor.clone() })).hidden[0].reason).toBe('missing-node');
    expect(evaluateAnnotations([created], frame, host({ frame, occurrence: null, surface: () => anchor.clone() })).hidden[0].reason).toBe('missing-node');
    const otherNode = { ...created, nodeId: 'node/pair/gone' };
    expect(evaluateAnnotations([otherNode], frame, host({ frame, surface: () => anchor.clone() })).hidden[0].reason).toBe('missing-node');

    expect(evaluateAnnotations([created], frame, host({ frame, keeps: false, surface: () => anchor.clone() })).hidden[0].reason).toBe('clipped');

    const behind = item([0, 0, 2000]);
    expect(evaluateAnnotations([behind], frame, host({ frame, surface: () => anchor.clone() })).hidden[0].reason).toBe('behind-camera');

    const clipAhead = { nodeId: NODE, revision: 9, poseRevision: frame.poseRevision + 1 };
    expect(evaluateAnnotations([created], frame, host({ frame, clip: clipAhead, surface: () => anchor.clone() })).hidden[0].reason).toBe('unavailable');
  });

  it('never draws a saved note on a rebound model: matching definitionBindingKey restores a unique instance, changed geometry stays pending', () => {
    const creationFrame = makeFrame();
    const created = item([0, 0, 0], 'note', creationFrame, SHA_A);
    const rebound = makeFrame({ binding: binding('server-a:1.1.2') });
    const anchor = new THREE.Vector3(0, 0, 0);
    const evaluate = (
      revision: { status: 'verified' | 'unverifiable'; modelRevision: string | null } | null,
      resolve: string | null,
      extra: { definitionBindingKey?: string; occurrence?: string | null; restoreAllowed?: boolean; snap?: AnnotationLayerHost['snapAnchorToMesh'] } = {},
    ) => evaluateAnnotations([created], rebound, host({
      frame: rebound, surface: () => anchor.clone(), revision, resolve: () => resolve, restoreAllowed: true, ...extra,
    }));
    expect(evaluate({ status: 'verified', modelRevision: SHA_A }, NODE).visible).toHaveLength(1);
    expect(evaluate({ status: 'verified', modelRevision: SHA_A }, null).hidden[0].reason).toBe('unverified');
    expect(evaluate({ status: 'verified', modelRevision: SHA_B }, NODE).hidden[0].reason).toBe('model-changed');
    // Transition until E-02b's typed revision reaches the page: a uniquely resolved instance with the same
    // definitionBindingKey as at creation shows its local anchors again after a normal rerun.
    expect(evaluate({ status: 'unverifiable', modelRevision: null }, NODE).visible).toHaveLength(1);
    expect(evaluate(null, NODE).visible).toHaveLength(1);
    // Without a unique resolution, with changed part geometry, or with a different occurrence it stays pending.
    expect(evaluate(null, null).hidden[0].reason).toBe('unverified');
    expect(evaluate({ status: 'unverifiable', modelRevision: null }, null).hidden[0].reason).toBe('unverified');
    expect(evaluate(null, NODE, { definitionBindingKey: 'def/cube@k2' }).hidden[0].reason).toBe('unverified');
    expect(evaluate(null, NODE, { occurrence: 'occ/pair/other' }).hidden[0].reason).toBe('unverified');
    // A pending binding still has a bindingId; restoration waits until previewState.gate() is open.
    expect(evaluate(null, NODE, { restoreAllowed: false }).hidden[0].reason).toBe('unverified');
    expect(evaluate({ status: 'verified', modelRevision: SHA_A }, NODE, { restoreAllowed: false }).hidden[0].reason).toBe('unverified');
    expect(evaluate({ status: 'verified', modelRevision: SHA_B }, NODE, { restoreAllowed: false }).hidden[0].reason).toBe('model-changed');
    // The overlay hands the frame's binding id to the gate check.
    const gate = vi.fn(() => true);
    evaluate(null, NODE, { restoreGate: gate });
    expect(gate).toHaveBeenCalledWith('server-a:1.1.2');
  });

  it('shares one binding decision between overlay visibility and list statuses', () => {
    const created = item([0, 0, 0], 'note', makeFrame(), SHA_A);
    const context = {
      bindingId: 'server-a:2.0.0',
      gateAllowed: true,
      revision: null,
      nodeOccurrence: () => ({ occurrenceKey: OCCURRENCE, definitionBindingKey: 'def/cube@k' }),
      nodeIdForOccurrence: () => NODE,
    };
    expect(resolveAnnotationBinding(created, context)).toEqual({ status: 'restored', nodeId: NODE });
    expect(resolveAnnotationBinding(created, { ...context, gateAllowed: false })).toEqual({ status: 'unverified' });
    expect(resolveAnnotationBinding(created, { ...context, bindingId: 'server-a:1.1.1' })).toEqual({ status: 'current', nodeId: NODE });
    expect(resolveAnnotationBinding(created, { ...context, nodeOccurrence: () => ({ occurrenceKey: OCCURRENCE, definitionBindingKey: 'def/cube@k2' }) })).toEqual({ status: 'unverified' });
    expect(resolveAnnotationBinding(created, { ...context, revision: { status: 'verified', modelRevision: SHA_B } })).toEqual({ status: 'model-changed' });
  });

  it('keeps the local anchor when the display pose moves and returns bit for bit on reset', () => {
    const rest = makeFrame({ cameraPosition: new THREE.Vector3(0, 0, 5), cameraTarget: new THREE.Vector3(), offsetMm: [0, 0, 0] });
    const moved = makeFrame({ cameraPosition: new THREE.Vector3(0, 0, 5), cameraTarget: new THREE.Vector3(), offsetMm: [20, 0, 0] });
    const created = item();
    const surfaceAt = (frame: PresentedFrame, point: AnnotationItem) => {
      const h = frameLocalCadToWorld(frame, point.nodeId)!;
      const anchor = new THREE.Vector3(...point.localCadPointMm).applyMatrix4(h);
      return () => anchor.clone();
    };
    const before = evaluateAnnotations([created], rest, host({ frame: rest, surface: surfaceAt(rest, created) }));
    const after = evaluateAnnotations([created], moved, host({ frame: moved, surface: surfaceAt(moved, created) }));
    const reset = evaluateAnnotations([created], rest, host({ frame: rest, surface: surfaceAt(rest, created) }));
    expect(before.visible[0].anchorWorldM[0]).toBeCloseTo(0.010, 12);
    expect(after.visible[0].anchorWorldM[0]).toBeCloseTo(0.030, 12);
    expect(after.visible[0].anchorWorldM[1]).toBeCloseTo(before.visible[0].anchorWorldM[1], 12);
    expect(after.visible[0].localCadPointMm).toEqual(created.localCadPointMm);
    expect(after.visible[0].label_offset_local_mm).toEqual(created.label_offset_local_mm);
    expect(reset.visible[0]).toEqual(before.visible[0]);
    expect(reset.visible[0].anchorCss).toEqual(before.visible[0].anchorCss);
    expect(moved.poseRevision).toBe(rest.poseRevision);
  });
});

describe('AnnotationLayer', () => {
  function layerHost() {
    let frame: PresentedFrame | null = makeFrame();
    let clip: { nodeId: string; revision: number; poseRevision: number } | null = null;
    const frameListeners = new Set<(f: PresentedFrame) => void>();
    const requestFrame = vi.fn();
    const full: AnnotationLayerHost = {
      presentedFrame: () => frame,
      keepsPoint: () => true,
      nearestVisibleSurface: () => new THREE.Vector3(0, 0, 0),
      getSectionClip: () => clip,
      nodeOccurrence: () => ({ occurrenceKey: OCCURRENCE, definitionBindingKey: 'def/cube@k' }),
      onFramePresented: (listener) => { frameListeners.add(listener); return () => frameListeners.delete(listener); },
      requestFrame,
    };
    return {
      host: full,
      requestFrame,
      emit(next: PresentedFrame | null, nextClip: typeof clip = null) {
        frame = next;
        clip = nextClip;
        if (next) for (const listener of frameListeners) listener(next);
      },
    };
  }

  it('stores a new list and evaluates only on the presented frame (no cross-frame snapshots)', () => {
    const rig = layerHost();
    const layer = new AnnotationLayer(rig.host);
    expect(layer.snapshot()).toEqual(EMPTY_ANNOTATION_SNAPSHOT);
    const created = item([0, 0, 0]);
    const listener = vi.fn();
    layer.subscribe(listener);
    layer.setAnnotations([created]);
    expect(layer.snapshot()).toEqual(EMPTY_ANNOTATION_SNAPSHOT);
    expect(listener).not.toHaveBeenCalled();
    expect(rig.requestFrame).toHaveBeenCalledTimes(1);

    const first = makeFrame();
    rig.emit(first);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(layer.snapshot().frame).toEqual(frameIdentity(first));
    expect(layer.snapshot().visible).toHaveLength(1);

    const clip = { nodeId: NODE, revision: 4, poseRevision: 3 };
    const next = makeFrame({ frameId: 2, sceneGeneration: 2 });
    rig.emit(next, clip);
    expect(layer.snapshot().frame).toEqual(frameIdentity(next));
    expect(layer.snapshot().section).toEqual(clip);

    layer.rebuild();
    expect(layer.snapshot().frame).toEqual(frameIdentity(next));
    expect(rig.requestFrame).toHaveBeenCalledTimes(2);
  });

  it('clears the snapshot at once when the last note is deleted and publishes nothing on frames while empty', () => {
    const rig = layerHost();
    const layer = new AnnotationLayer(rig.host);
    const listener = vi.fn();
    layer.subscribe(listener);
    layer.setAnnotations([item([0, 0, 0])]);
    rig.emit(makeFrame());
    expect(layer.snapshot().visible).toHaveLength(1);
    listener.mockClear();

    layer.setAnnotations([]);
    expect(layer.snapshot()).toEqual(EMPTY_ANNOTATION_SNAPSHOT);
    expect(listener).toHaveBeenCalledTimes(1);
    listener.mockClear();
    rig.emit(makeFrame({ frameId: 3 }));
    expect(listener).not.toHaveBeenCalled();
  });

  it('hides every note when the frame has no binding and exposes unavailable hidden entries', () => {
    const rig = layerHost();
    const layer = new AnnotationLayer(rig.host);
    layer.setAnnotations([item([0, 0, 0])]);
    rig.emit(makeFrame({ binding: null }));
    expect(layer.snapshot().visible).toEqual([]);
    expect(layer.snapshot().hidden[0].reason).toBe('unavailable');

    rig.emit(null);
    expect(layer.snapshot().hidden[0].reason).toBe('unavailable');

    layer.dispose();
    const listener = vi.fn();
    layer.subscribe(listener);
    layer.setAnnotations([item([0, 0, 0])]);
    expect(listener).not.toHaveBeenCalled();
  });
});
