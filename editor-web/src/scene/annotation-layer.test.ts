import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';

import type { InspectionHit } from '../lib/inspection-contracts';
import { applyOrthographic } from './camera-projection';
import { displayMatrix, type Vec3Mm } from './explode-pose';
import { frameIdentity, frameLocalCadToWorld, frameWorldToClientCss, type PresentedFrame } from './presented-frame';
import {
  ANNOTATION_STYLE,
  AnnotationLayer,
  EMPTY_ANNOTATION_SNAPSHOT,
  createAnnotationItem,
  defaultLabelOffsetLocalMm,
  evaluateAnnotations,
  frameRayThroughPoint,
  hitStillCurrent,
  layoutAnnotationLabel,
  withAnnotationText,
  type AnnotationItem,
  type AnnotationLayerHost,
  type SurfaceHit,
} from './annotation-layer';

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
  viewport?: PresentedFrame['viewport'];
};

function makeFrame(options: FrameOptions = {}): PresentedFrame {
  const projection = options.projection ?? 'perspective';
  const clip = options.clip ?? 'webgl';
  const position = options.cameraPosition ?? new THREE.Vector3(0, 0, 1);
  const target = options.cameraTarget ?? new THREE.Vector3(0, 0, 0);
  const camera = new THREE.PerspectiveCamera(45, 800 / 600, 0.01, 100);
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
  clip?: { nodeId: string; revision: number; poseRevision: number } | null;
  revision?: { status: 'verified' | 'unverifiable'; modelRevision: string | null } | null;
  resolve?: (occurrenceKey: string) => string | null;
}): Pick<AnnotationLayerHost, 'keepsPoint' | 'nearestVisibleSurface' | 'nodeOccurrence' | 'getSectionClip'> &
  Partial<Pick<AnnotationLayerHost, 'nearestVisibleSurfaceHit' | 'modelRevision' | 'nodeIdForOccurrence'>> {
  const hitFn = options.hit ?? (options.surface
    ? (ray: THREE.Ray) => {
        const point = options.surface!(ray);
        return point ? { point, nodeId: null, entityId: null } : null;
      }
    : null);
  return {
    keepsPoint: () => options.keeps ?? true,
    nearestVisibleSurface: (ray) => (options.surface ? options.surface(ray) : hitFn?.(ray)?.point ?? null),
    ...(hitFn ? { nearestVisibleSurfaceHit: hitFn } : {}),
    ...(options.revision !== undefined ? { modelRevision: () => options.revision ?? null } : {}),
    ...(options.resolve ? { nodeIdForOccurrence: options.resolve } : {}),
    nodeOccurrence: () => (options.occurrence === null ? null : { occurrenceKey: options.occurrence ?? OCCURRENCE, definitionBindingKey: 'def/cube@k' }),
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

  it('falls back without a frame and lays out wrapped label lines deterministically', () => {
    expect(defaultLabelOffsetLocalMm(null, NODE, LOCAL, 'x')).toEqual([6, 6, 0]);
    const box = layoutAnnotationLabel('line one\n第二行 second line', ANNOTATION_STYLE);
    expect(box.lines[0]).toBe('line one');
    expect(box.lines.length).toBeGreaterThanOrEqual(2);
    expect(box.widthPx).toBeGreaterThan(0);
    expect(box.heightPx).toBe(box.lines.length * box.lineHeightPx + 2 * (box.paddingYPx + box.borderPx));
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
      hit: (ray) => {
        const h = frameLocalCadToWorld(laterFrame, NODE)!;
        return { point: new THREE.Vector3(...fromClick.localCadPointMm).applyMatrix4(h), nodeId: NODE, entityId: fromClick.entityId ?? null };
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
    const created = item();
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

  it('keeps a valid anchor with no surface in front visible (outline vertices and edges)', () => {
    const frame = makeFrame();
    const created = item([0, 0, 0]);
    const snapshot = evaluateAnnotations([created], frame, host({ frame }));
    expect(snapshot.hidden).toEqual([]);
    expect(snapshot.visible).toHaveLength(1);
    expect(snapshot.visible[0].surfaceDepthM).toBeNull();
  });

  it('allows only the anchor\'s own face (or same node for an edge/vertex) the refinement chord allowance', () => {
    const frame = makeFrame();
    const created = item([0, 0, 0]);
    const anchor = new THREE.Vector3(0, 0, 0);
    const deltaHit = (delta: number, nodeId: string, entityId: string | null) => (ray: THREE.Ray): SurfaceHit => ({
      point: anchor.clone().addScaledVector(ray.direction, -delta),
      nodeId,
      entityId,
    });
    const visible = (hit: (ray: THREE.Ray) => SurfaceHit) =>
      evaluateAnnotations([created], frame, host({ frame, hit })).visible.length;
    expect(visible(deltaHit(99e-6, NODE, 'entity/cube/face/f-3'))).toBe(1);
    expect(visible(deltaHit(3e-4, NODE, 'entity/cube/face/f-3'))).toBe(0);
    expect(visible(deltaHit(50e-6, NODE, 'entity/cube/face/f-4'))).toBe(0);
    expect(visible(deltaHit(50e-6, 'node/pair/base', 'entity/cube/face/f-3'))).toBe(0);

    const edgeHit = makeHit([0, 0, 0], [0, 0, 0], { kind: 'edge', entityId: 'entity/cube/edge/e-5', topologyToken: 'e-5' });
    const edge = createAnnotationItem(edgeHit, 'edge', 'edge note', frame)!;
    expect(evaluateAnnotations([edge], frame, host({ frame, hit: deltaHit(50e-6, NODE, 'entity/cube/face/f-3') })).visible).toHaveLength(1);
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

  it('never draws a saved note on a rebound model: same verified version resolves the instance, a different version marks it changed, otherwise pending', () => {
    const creationFrame = makeFrame();
    const created = item([0, 0, 0], 'note', creationFrame, SHA_A);
    const rebound = makeFrame({ binding: binding('server-a:1.1.2') });
    const anchor = new THREE.Vector3(0, 0, 0);
    const visible = (revision: { status: 'verified' | 'unverifiable'; modelRevision: string | null } | null, resolve: string | null) =>
      evaluateAnnotations([created], rebound, host({
        frame: rebound, surface: () => anchor.clone(), revision, resolve: () => resolve,
      }));
    expect(visible({ status: 'verified', modelRevision: SHA_A }, NODE).visible).toHaveLength(1);
    expect(visible({ status: 'verified', modelRevision: SHA_A }, null).hidden[0].reason).toBe('unverified');
    expect(visible({ status: 'verified', modelRevision: SHA_B }, NODE).hidden[0].reason).toBe('model-changed');
    expect(visible({ status: 'unverifiable', modelRevision: null }, NODE).hidden[0].reason).toBe('unverified');
    expect(visible(null, NODE).hidden[0].reason).toBe('unverified');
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
