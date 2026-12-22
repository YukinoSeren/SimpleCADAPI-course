import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';

import type { InspectionHit } from '../lib/inspection-contracts';
import { applyOrthographic } from './camera-projection';
import { displayMatrix, type Vec3Mm } from './explode-pose';
import { frameLocalCadToWorld, frameWorldToClientCss, frameIdentity, type PresentedFrame } from './presented-frame';
import {
  ANNOTATION_STYLE,
  AnnotationLayer,
  EMPTY_ANNOTATION_SNAPSHOT,
  createAnnotationItem,
  defaultLabelOffsetLocalMm,
  evaluateAnnotations,
  frameRayThroughPoint,
  hitStillCurrent,
  withAnnotationText,
  type AnnotationItem,
  type AnnotationLayerHost,
} from './annotation-layer';

const NODE = 'node/pair/lid';
const OCCURRENCE = 'occ/pair/lid';
const LOCAL: Vec3Mm = [10, 20, 30];
const ROOT_ROTATION = Math.PI / 2;

function modelRoot(): THREE.Matrix4 {
  const root = new THREE.Object3D();
  root.rotation.x = ROOT_ROTATION;
  root.updateMatrixWorld(true);
  return root.matrixWorld.clone();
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
  const binding = options.binding === undefined
    ? {
        session: {
          serverInstanceId: 'server-a', workspaceId: 'w', notebookKey: 'pair.py',
          activationEpoch: 1, kernelEpoch: 1, modelPublishId: 1,
        },
        bindingId: 'server-a:1.1.1',
        bindingStatus: 'ready' as const,
      }
    : options.binding;
  const poseRevision = options.poseRevision ?? 3;
  return {
    viewportGeneration: 1,
    frameId: options.frameId ?? 1,
    backend: 'WebGL2',
    binding,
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
    viewport: { originCss: [120, 80], widthCss: 800, heightCss: 600, pixelRatio: 2, drawingBuffer: [1600, 1200] },
  };
}

function makeHit(local: Vec3Mm = LOCAL, world: Vec3Mm = [0.01, 0.02, 0.03]): InspectionHit {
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
  };
}

function host(options: {
  frame: PresentedFrame | null;
  keeps?: boolean;
  occurrence?: string | null;
  surface?: (ray: THREE.Ray) => THREE.Vector3 | null;
  clip?: { nodeId: string; revision: number; poseRevision: number } | null;
}): Pick<AnnotationLayerHost, 'keepsPoint' | 'nearestVisibleSurface' | 'nodeOccurrence' | 'getSectionClip'> {
  return {
    keepsPoint: () => options.keeps ?? true,
    nearestVisibleSurface: (ray) => (options.surface ? options.surface(ray) : null),
    nodeOccurrence: () => (options.occurrence === null ? null : { occurrenceKey: options.occurrence ?? OCCURRENCE, definitionBindingKey: 'def/cube@k' }),
    getSectionClip: () => options.clip ?? null,
  };
}

function item(local: Vec3Mm = LOCAL, text = 'check this hole'): AnnotationItem {
  const frame = makeFrame();
  const created = createAnnotationItem(makeHit(local), 'a1', text, frame);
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
    expect(created.localCadPointMm).toEqual([10, 20, 30]);
    expect(created.anchor_world_mm_at_save).toEqual([10, 20, 30]);
    expect(created.poseRevision).toBe(3);
    expect(created.label_offset_local_mm.every(Number.isFinite)).toBe(true);
    expect(Math.hypot(...created.label_offset_local_mm)).toBeGreaterThan(0);
    expect(created.label_offset_local_mm).not.toEqual(defaultLabelOffsetLocalMm(null, NODE, LOCAL));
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

  it('uses the camera axes for the default label offset and falls back without a frame', () => {
    expect(defaultLabelOffsetLocalMm(null, NODE, LOCAL)).toEqual([6, 6, 0]);
    const offset = defaultLabelOffsetLocalMm(makeFrame(), NODE, LOCAL, 0.010, 0.007);
    expect(offset.every(Number.isFinite)).toBe(true);
    expect(Math.hypot(...offset)).toBeGreaterThan(0);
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
    expect(snapshot.style).toBe(ANNOTATION_STYLE);
    expect(snapshot.viewport?.widthCss).toBe(800);
    expect(visible.anchorDepthM - visible.surfaceDepthM).toBeCloseTo(0, 12);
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

  it('hides annotations with a reason when the frame, instance, section or occlusion is unavailable', () => {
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
    expect(evaluateAnnotations([created], frame, host({ frame, surface: () => null })).hidden[0].reason).toBe('no-surface');

    const behind = item([0, 0, 2000]);
    expect(evaluateAnnotations([behind], frame, host({ frame, surface: () => anchor.clone() })).hidden[0].reason).toBe('behind-camera');

    const clipAhead = { nodeId: NODE, revision: 9, poseRevision: frame.poseRevision + 1 };
    expect(evaluateAnnotations([created], frame, host({ frame, clip: clipAhead, surface: () => anchor.clone() })).hidden[0].reason).toBe('unavailable');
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

  it('evaluates against its presented frame, follows new frames and exposes the same-frame snapshot', () => {
    const rig = layerHost();
    const layer = new AnnotationLayer(rig.host);
    expect(layer.snapshot()).toEqual(EMPTY_ANNOTATION_SNAPSHOT);
    const created = item([0, 0, 0]);
    const listener = vi.fn();
    layer.subscribe(listener);
    layer.setAnnotations([created]);
    expect(listener).toHaveBeenCalled();
    expect(layer.snapshot().visible).toHaveLength(1);
    expect(layer.snapshot().frame).toEqual(frameIdentity(makeFrame()));

    const clip = { nodeId: NODE, revision: 4, poseRevision: 3 };
    const next = makeFrame({ frameId: 2, sceneGeneration: 2 });
    rig.emit(next, clip);
    expect(layer.snapshot().frame).toEqual(frameIdentity(next));
    expect(layer.snapshot().section).toEqual(clip);

    layer.rebuild();
    expect(rig.requestFrame).toHaveBeenCalledTimes(1);

    rig.emit(null);
    layer.rebuild();
    expect(layer.snapshot().frame).toBeNull();
    expect(layer.snapshot().hidden[0].reason).toBe('unavailable');

    layer.dispose();
    listener.mockClear();
    layer.setAnnotations([]);
    expect(listener).not.toHaveBeenCalled();
  });
});
