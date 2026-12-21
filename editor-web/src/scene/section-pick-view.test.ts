// Integration tests for S-04 on the real SceneView + BRepRenderer + S-02 clipping + E-04 hits.
// Covers P0-1..P0-4 plus reviewer-requested edge cases: ±0.0005 mm probes, flip, explode/reset,
// cross-plane [-0.5, +0.5] mm edge at 0.2 mm effective screen tolerance, perspective far-end prefilter,
// hollow DoubleSide interior wall hit, moving a non-target blocker without updating clip.poseRevision,
// sectionKeepsEntity partial/full/null states, and IA-04 fixed 0 / 0.5e-6 / 2e-6 m depth contrast.

import * as THREE from 'three';
import { LineSegmentsBVH, MeshBVH } from 'three-mesh-bvh';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { emptyMeasurementSelection, measurementCandidates } from '../lib/measure-selection';
import type { PreviewData, PreviewPart, PreviewTransform } from '../lib/preview';
import { applyOrthographic } from './camera-projection';
import { displayMatrix, localCadPointToWorld, type Vec3Mm } from './explode-pose';
import type { FrameContext } from './presented-frame';
import { ANNOTATION_SAME_DEPTH_TOLERANCE_M } from './section-pick';

const WIDTH = 1000;
const HEIGHT = 1000;

vi.mock('three/webgpu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('three/webgpu')>();
  class FakeRenderer {
    domElement = {
      style: {} as Record<string, string>, clientWidth: WIDTH, clientHeight: HEIGHT,
      addEventListener() {}, removeEventListener() {}, remove() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: WIDTH, height: HEIGHT }),
    };
    backend = { isWebGPUBackend: true };
    init = () => new Promise<void>(() => {});
    setClearColor() {}
    getClearColor(color: THREE.Color) { return color; }
    getClearAlpha() { return 1; }
    setPixelRatio() {}
    getPixelRatio() { return 1; }
    setSize() {}
    getSize(target: THREE.Vector2) { return target.set(WIDTH, HEIGHT); }
    getDrawingBufferSize(target: THREE.Vector2) { return target.set(WIDTH, HEIGHT); }
    setAnimationLoop() {}
    setRenderTarget() {}
    getRenderTarget() { return null; }
    render() {}
    dispose() {}
  }
  return { ...actual, WebGPURenderer: FakeRenderer };
});

vi.mock('three/addons/controls/TrackballControls.js', () => ({
  TrackballControls: class {
    target = new THREE.Vector3();
    enabled = true;
    keys: string[] = [];
    _movePrev = new THREE.Vector2(); _moveCurr = new THREE.Vector2(); _lastAngle = 0;
    _zoomStart = new THREE.Vector2(); _zoomEnd = new THREE.Vector2();
    _panStart = new THREE.Vector2(); _panEnd = new THREE.Vector2();
    update() {}
    handleResize() {}
    dispose() {}
    addEventListener() {}
    removeEventListener() {}
  },
}));

const { SceneView } = await import('./scene-view');
type View = InstanceType<typeof SceneView>;

beforeAll(() => {
  const context = new Proxy({}, { get: () => () => {} });
  vi.stubGlobal('window', { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, getContext: () => context }) });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => {});
});
afterAll(() => { vi.unstubAllGlobals(); });

const IDENTITY: PreviewTransform = {
  origin: [0, 0, 0], x_axis: [1, 0, 0], y_axis: [0, 1, 0], z_axis: [0, 0, 1],
};

const BINDING: FrameContext = {
  binding: {
    session: { serverInstanceId: 'srv', workspaceId: 'ws', notebookKey: 's04.py', activationEpoch: 1, kernelEpoch: 1, modelPublishId: 1 },
    bindingId: 'binding-s04', bindingStatus: 'ready',
  },
  explode: null,
};

/** CAD mm -> glTF metres, (x, y, z) -> (x, z, -y) / 1000. */
const gltf = (p: Vec3Mm): [number, number, number] => [p[0] / 1000, p[2] / 1000, -p[1] / 1000];

/** Build a CAD-XY quad at `zMm` facing +Z (front) or -Z (back). */
function quadVertices(x0: number, x1: number, y0: number, y1: number, zMm: number, facingPlusZ = true): number[] {
  const a = gltf([x0, y0, zMm]);
  const b = gltf([x1, y0, zMm]);
  const c = gltf([x1, y1, zMm]);
  const d = gltf([x0, y1, zMm]);
  return facingPlusZ
    ? [...a, ...b, ...c, ...a, ...c, ...d]
    : [...a, ...c, ...b, ...a, ...d, ...c];
}

function createView(preview: PreviewData): View {
  const host = { clientWidth: WIDTH, clientHeight: HEIGHT, append() {}, appendChild() {}, addEventListener() {}, removeEventListener() {} } as unknown as HTMLElement;
  const view = new SceneView(host, { interactive: false, ssao: false });
  view.engine.setFrameContext(() => BINDING);
  view.loadPreview(preview);
  return view;
}

/** Configure orthographic camera looking from +Z to origin with exact `pxPerMm` scale. */
function setOrthoTopDown(view: View, pxPerMm: number, cameraZ = 1): void {
  const camera = view.engine.camera as THREE.PerspectiveCamera;
  const viewHeightM = (HEIGHT / pxPerMm) * 1e-3;
  const distance = (viewHeightM / 2) / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  camera.aspect = WIDTH / HEIGHT;
  camera.near = 0.001;
  camera.far = 10;
  camera.up.set(0, 1, 0);
  camera.position.set(0, 0, cameraZ);
  view.engine.controls.target.set(0, 0, 0);
  camera.lookAt(0, 0, 0);
  camera.userData.orthographic = true;
  applyOrthographic(camera, distance);
  camera.updateMatrixWorld(true);
}

function pointerAtWorld(view: View, world: THREE.Vector3, dxPx = 0, dyPx = 0): PointerEvent {
  const ndc = world.clone().project(view.engine.camera);
  return {
    clientX: ((ndc.x + 1) / 2) * WIDTH + dxPx,
    clientY: ((1 - ndc.y) / 2) * HEIGHT + dyPx,
    ctrlKey: false,
    metaKey: false,
  } as PointerEvent;
}

function firstCandidate(view: View, event: PointerEvent) {
  return measurementCandidates(view.pickMeasurementCandidates(event), emptyMeasurementSelection())[0];
}

function barPreview(): PreviewData {
  // 10 x 3 x 4 mm bar on X in [0, 10] mm plus a separate unclipped sibling at Y = 20 mm.
  const bar: PreviewPart = {
    key: 'k-bar',
    definitionId: 'bar',
    positions: new Float32Array([
      // Face left at x = 0 (y in [0,3], z in [0,4])
      ...gltf([0, 0, 0]), ...gltf([0, 3, 0]), ...gltf([0, 0, 4]),
      // Face top at z = 4 (x in [0,10], y in [0,3])
      ...quadVertices(0, 10, 0, 3, 4, true),
    ]),
    normals: new Float32Array(9 * 3).fill(0),
    indices: new Uint32Array([0, 1, 2, 3, 4, 5, 6, 7, 8]),
    edgePositions: new Float32Array([
      // Long edge along X: [0, 10] at y=0, z=4
      ...gltf([0, 0, 4]), ...gltf([10, 0, 4]),
      // Left short edge at x=0, y in [0, 3], z=4
      ...gltf([0, 0, 4]), ...gltf([0, 3, 4]),
      // Cross-plane test edge [-0.5, +0.5] at y = -5, z = 4 (centered around x = 0)
      ...gltf([-0.5, -5, 4]), ...gltf([0.5, -5, 4]),
    ]),
    edgeIndices: new Uint32Array([0, 1, 2, 3, 4, 5]),
    vertexPositions: new Float32Array([
      ...gltf([0, 0, 4]),
      ...gltf([10, 0, 4]),
    ]),
    vertexIds: ['entity/bar/vertex/v-left', 'entity/bar/vertex/v-right'],
    faceGroups: [
      { entity_id: 'entity/bar/face/f-left', first_index: 0, index_count: 3 },
      { entity_id: 'entity/bar/face/f-top', first_index: 3, index_count: 6 },
    ],
    edgeGroups: [
      { entity_id: 'entity/bar/edge/e-long', first_index: 0, index_count: 2 },
      { entity_id: 'entity/bar/edge/e-left', first_index: 2, index_count: 2 },
      { entity_id: 'entity/bar/edge/e-cross', first_index: 4, index_count: 2 },
    ],
    solidEntityId: 'entity/bar/solid/s-1',
  };

  const sibling: PreviewPart = {
    key: 'k-sibling',
    definitionId: 'sibling',
    positions: new Float32Array(quadVertices(-5, 5, 15, 25, 4, true)),
    normals: new Float32Array(6 * 3).fill(0),
    indices: new Uint32Array([0, 1, 2, 3, 4, 5]),
    edgePositions: new Float32Array([...gltf([-5, 15, 4]), ...gltf([5, 15, 4])]),
    edgeIndices: new Uint32Array([0, 1]),
    vertexPositions: new Float32Array(gltf([0, 20, 4])),
    vertexIds: ['entity/sibling/vertex/v-0'],
    faceGroups: [{ entity_id: 'entity/sibling/face/f-top', first_index: 0, index_count: 6 }],
    edgeGroups: [{ entity_id: 'entity/sibling/edge/e-front', first_index: 0, index_count: 2 }],
    solidEntityId: 'entity/sibling/solid/s-1',
  };

  return {
    parts: new Map([['k-bar', bar], ['k-sibling', sibling]]),
    nodes: [
      { nodeId: 'node/bar', partKey: 'k-bar', definitionId: 'bar', displayName: 'bar', transform: IDENTITY, occurrenceKey: 'occ/bar', definitionBindingKey: 'def/bar@k-bar' },
      { nodeId: 'node/sibling', partKey: 'k-sibling', definitionId: 'sibling', displayName: 'sibling', transform: IDENTITY, occurrenceKey: 'occ/sibling', definitionBindingKey: 'def/sibling@k-sibling' },
    ],
    missing: [],
  };
}

describe('SceneView S-04 probes, flip, explode/reset, and non-target isolation (P0-1)', () => {
  it('checks -0.0005 / 0 / +0.0005 mm probes across flip, explode, reset, clear, and non-target nodes', () => {
    const view = createView(barPreview());
    view.setSectionClip({ nodeId: 'node/bar', localOriginMm: [6, 0, 0], localNormal: [1, 0, 0] });

    const probeAt = (localXMm: number) =>
      localCadPointToWorld(view.inspectionPose('node/bar')!.pose, [localXMm, 1.5, 4]);

    expect([5.9995, 6.0, 6.0005].map((x) => view.keepsPoint('node/bar', probeAt(x)))).toEqual([false, true, true]);
    expect([5.9995, 6.0, 6.0005].map((x) => view.keepsPoint('node/sibling', probeAt(x)))).toEqual([true, true, true]);

    // Flip normal: sides swap, zero remains kept.
    view.setSectionClip({ nodeId: 'node/bar', localOriginMm: [6, 0, 0], localNormal: [-1, 0, 0] });
    expect([5.9995, 6.0, 6.0005].map((x) => view.keepsPoint('node/bar', probeAt(x)))).toEqual([true, true, false]);

    // Explode target by +15 mm in X: clip.poseRevision syncs with engine.poseRevision and world probes follow.
    view.setSectionClip({ nodeId: 'node/bar', localOriginMm: [6, 0, 0], localNormal: [1, 0, 0] });
    const assembled = view.engine.getNodeAssembledMatrix('node/bar')!;
    view.engine.setNodeDisplayMatrices(new Map([['node/bar', displayMatrix(assembled, [15, 0, 0])]]));
    expect(view.getSectionClip()!.poseRevision).toBe(view.engine.poseRevision);
    // Old world x = 6 mm is now at local x = -9 mm -> clipped; new world x = 21 mm is local x = 6 mm -> kept.
    expect(view.keepsPoint('node/bar', new THREE.Vector3(0.006, 0.0015, 0.004))).toBe(false);
    expect([5.9995, 6.0, 6.0005].map((x) => view.keepsPoint('node/bar', probeAt(x)))).toEqual([false, true, true]);

    // Reset display matrices: clip.poseRevision syncs again and probes return to assembled pose.
    view.engine.resetNodeDisplayMatrices();
    expect(view.getSectionClip()!.poseRevision).toBe(view.engine.poseRevision);
    expect([5.9995, 6.0, 6.0005].map((x) => view.keepsPoint('node/bar', probeAt(x)))).toEqual([false, true, true]);

    // Clear section clip: all points kept.
    view.clearSectionClip();
    expect([5.9995, 6.0, 6.0005].map((x) => view.keepsPoint('node/bar', probeAt(x)))).toEqual([true, true, true]);
  });
});

describe('SceneView cross-plane edge clipping and perspective far-end prefilter (P0-2)', () => {
  it('clips [-0.5, +0.5] mm edge, hits clipped endpoint at 0.1 mm within 0.2 mm screen tolerance, and misses outside', () => {
    const view = createView(barPreview());
    // 25 CSS px / mm -> 5 CSS px edge tolerance equals 0.2 mm exactly.
    setOrthoTopDown(view, 25);
    view.setSectionClip({ nodeId: 'node/bar', localOriginMm: [0, 0, 0], localNormal: [1, 0, 0] });
    view.setSelectionMode('edge');

    // Pointer 0.1 mm on the clipped side of x = 0 (2.5 CSS px <= 5 CSS px).
    const nearClippedEvent = pointerAtWorld(view, new THREE.Vector3(-0.0001, -0.005, 0.004));
    const picked = view.pick(nearClippedEvent);
    expect(picked).not.toBeNull();
    expect(picked!.nodeId).toBe('node/bar');
    expect(picked!.entityId).toBe('entity/bar/edge/e-cross');
    expect(picked!.hit).toMatchObject({ occurrenceKey: 'occ/bar', kind: 'edge', topologyToken: 'e-cross' });
    expect(picked!.hit!.localCadPointMm[0]).toBeCloseTo(0, 6);
    expect(picked!.hit!.worldPointM[0]).toBeCloseTo(0, 9);

    // Measurement candidate (hover) and pickInspectionHit (commit) agree on the exact same entity and clipped endpoint.
    const candidate = firstCandidate(view, nearClippedEvent);
    expect(candidate).toBeDefined();
    expect(candidate!.entityId).toBe('entity/bar/edge/e-cross');
    expect(candidate!.pointWorld[0]).toBeCloseTo(0, 9);
    expect(candidate!.hit).toMatchObject({ occurrenceKey: 'occ/bar', kind: 'edge', topologyToken: 'e-cross' });
    expect(candidate!.hit!.localCadPointMm[0]).toBeCloseTo(0, 6);
    expect(view.pickInspectionHit(nearClippedEvent)).toEqual(candidate!.hit);

    // Pointer 0.3 mm on the clipped side (7.5 CSS px > 5 CSS px): outside tolerance -> no hit.
    const farClippedEvent = pointerAtWorld(view, new THREE.Vector3(-0.0003, -0.005, 0.004));
    expect(view.pick(farClippedEvent)).toBeNull();
    expect(view.pickMeasurementCandidates(farClippedEvent).filter((c) => c.entityId === 'entity/bar/edge/e-cross')).toHaveLength(0);
    expect(view.pickInspectionHit(farClippedEvent)).toBeNull();
  });

  it('does not miss a far-side edge within 5 CSS px in perspective pick() when controls.target is near the camera', () => {
    const view = createView(barPreview());
    const camera = view.engine.camera as THREE.PerspectiveCamera;
    camera.userData.orthographic = false;
    camera.fov = 45;
    camera.aspect = WIDTH / HEIGHT;
    camera.near = 0.001;
    camera.far = 20;
    camera.up.set(0, 1, 0);
    camera.position.set(0, -0.005, 1.0);
    // Deliberately park controls.target very close to the camera so the old distanceTo(target) threshold would be tiny.
    view.engine.controls.target.set(0, -0.005, 0.95);
    camera.lookAt(0, -0.005, 0.004);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);

    view.setSectionClip({ nodeId: 'node/bar', localOriginMm: [0, 0, 0], localNormal: [1, 0, 0] });
    view.setSelectionMode('edge');

    // Click 3 CSS px to the left (clipped side) of the clipped endpoint (0, -5, 4) mm.
    const event = pointerAtWorld(view, new THREE.Vector3(0, -0.005, 0.004), -3, 0);
    const picked = view.pick(event);
    expect(picked).not.toBeNull();
    expect(picked!.entityId).toBe('entity/bar/edge/e-cross');
    expect(picked!.hit!.localCadPointMm[0]).toBeCloseTo(0, 6);
  });
});

describe('SceneView occlusion, DoubleSide interior wall, and moving non-target blocker (P0-3 / P0-4)', () => {
  function layeredPreview(): PreviewData {
    // Hollow shell with front face at z = 20 mm and inner back wall (facing -Z, rendered DoubleSide when clipped) at z = 5 mm.
    const shell: PreviewPart = {
      key: 'k-shell',
      definitionId: 'shell',
      positions: new Float32Array([
        ...quadVertices(-20, 20, -20, 20, 20, true),
        ...quadVertices(-20, 20, -20, 20, 5, false),
      ]),
      normals: new Float32Array(12 * 3).fill(0),
      indices: new Uint32Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
      edgePositions: new Float32Array([...gltf([-20, 0, 20]), ...gltf([20, 0, 20])]),
      edgeIndices: new Uint32Array([0, 1]),
      vertexPositions: new Float32Array(gltf([0, 0, 20])),
      vertexIds: ['entity/shell/vertex/v-0'],
      faceGroups: [
        { entity_id: 'entity/shell/face/f-outer', first_index: 0, index_count: 6 },
        { entity_id: 'entity/shell/face/f-inner', first_index: 6, index_count: 6 },
      ],
      edgeGroups: [{ entity_id: 'entity/shell/edge/e-outer', first_index: 0, index_count: 2 }],
      solidEntityId: 'entity/shell/solid/s-1',
    };

    // Inner body behind the shell at z = -10 mm with an inspectable edge across x in [-10, 10].
    const body: PreviewPart = {
      key: 'k-body',
      definitionId: 'body',
      positions: new Float32Array(quadVertices(-15, 15, -15, 15, -10, true)),
      normals: new Float32Array(6 * 3).fill(0),
      indices: new Uint32Array([0, 1, 2, 3, 4, 5]),
      edgePositions: new Float32Array([...gltf([-10, 0, -10]), ...gltf([10, 0, -10])]),
      edgeIndices: new Uint32Array([0, 1]),
      vertexPositions: new Float32Array(gltf([0, 0, -10])),
      vertexIds: ['entity/body/vertex/v-hole'],
      faceGroups: [{ entity_id: 'entity/body/face/f-top', first_index: 0, index_count: 6 }],
      edgeGroups: [{ entity_id: 'entity/body/edge/e-hole', first_index: 0, index_count: 2 }],
      solidEntityId: 'entity/body/solid/s-1',
    };

    return {
      parts: new Map([['k-shell', shell], ['k-body', body]]),
      nodes: [
        { nodeId: 'node/shell', partKey: 'k-shell', definitionId: 'shell', displayName: 'shell', transform: IDENTITY, occurrenceKey: 'occ/shell', definitionBindingKey: 'def/shell@k-shell' },
        { nodeId: 'node/body', partKey: 'k-body', definitionId: 'body', displayName: 'body', transform: IDENTITY, occurrenceKey: 'occ/body', definitionBindingKey: 'def/body@k-body' },
      ],
      missing: [],
    };
  }

  it('lets clipped outer shell stop occluding, hits DoubleSide inner wall, and preserves SceneView.raycaster state', () => {
    const view = createView(layeredPreview());
    setOrthoTopDown(view, 10);
    const centerRay = new THREE.Ray(new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 0, -2));

    // Unclipped: shell front at z = 20 mm occludes body's hole edge at z = -10 mm.
    expect(view.nearestVisibleSurface(centerRay)!.z).toBeCloseTo(0.02, 6);
    const clickCenter = pointerAtWorld(view, new THREE.Vector3(0, 0, -0.01));
    view.setSelectionMode('edge');
    expect(view.pick(clickCenter)!.nodeId).toBe('node/shell');

    // Clip shell at z <= 10 mm: outer face at z = 20 mm is clipped, inner back wall at z = 5 mm is DoubleSide & visible!
    view.setSectionClip({ nodeId: 'node/shell', localOriginMm: [0, 0, 10], localNormal: [0, 0, -1] });
    const rayBefore = view['raycaster'].ray.clone();
    const thresholdBefore = view['raycaster'].params.Line.threshold;
    const innerSurface = view.nearestVisibleSurface(centerRay);
    expect(innerSurface).not.toBeNull();
    expect(innerSurface!.z).toBeCloseTo(0.005, 6);
    // Independent Raycaster guarantee: SceneView.raycaster is completely untouched.
    expect(view['raycaster'].ray.origin.equals(rayBefore.origin)).toBe(true);
    expect(view['raycaster'].ray.direction.equals(rayBefore.direction)).toBe(true);
    expect(view['raycaster'].params.Line.threshold).toBe(thresholdBefore);

    // Clip past the entire shell (z <= 0 mm): shell stops occluding body -> body's edge and face become pickable.
    view.setSectionClip({ nodeId: 'node/shell', localOriginMm: [0, 0, 0], localNormal: [0, 0, -1] });
    expect(view.nearestVisibleSurface(centerRay)!.z).toBeCloseTo(-0.01, 6);
    const edgePick = view.pick(clickCenter);
    const edgeCand = firstCandidate(view, clickCenter);
    const hit = view.pickInspectionHit(clickCenter);
    expect(edgePick).toMatchObject({ nodeId: 'node/body', entityId: 'entity/body/edge/e-hole' });
    expect(edgeCand).toMatchObject({ nodeId: 'node/body', entityId: 'entity/body/edge/e-hole', kind: 'edge' });
    expect(hit).toEqual(edgeCand!.hit);
    expect(edgePick!.hit!.topologyToken).toBe(hit!.topologyToken);
    expect(edgePick!.hit!.occurrenceKey).toBe(hit!.occurrenceKey);
    expect(edgePick!.hit!.localCadPointMm[2]).toBeCloseTo(hit!.localCadPointMm[2], 6);

    // Closing section restores occlusion by the shell.
    view.clearSectionClip();
    expect(view.nearestVisibleSurface(centerRay)!.z).toBeCloseTo(0.02, 6);
  });

  it('recomputes occlusion when ONLY a non-target instance moves while clip.poseRevision stays behind engine.poseRevision', () => {
    const view = createView(layeredPreview());
    setOrthoTopDown(view, 10);

    // Section `node/body` (keep x >= -50 so body stays visible); leave `node/shell` unclipped as the movable occluder.
    view.setSectionClip({ nodeId: 'node/body', localOriginMm: [-50, 0, 0], localNormal: [1, 0, 0] });
    const clipBefore = view.getSectionClip()!;
    const ray = new THREE.Ray(new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 0, -1));
    expect(view.nearestVisibleSurface(ray)!.z).toBeCloseTo(0.02, 6); // blocked by shell

    // Move ONLY `node/shell` away by +100 mm in X: `clip.poseRevision` intentionally lags `engine.poseRevision`.
    const shellAssembled = view.engine.getNodeAssembledMatrix('node/shell')!;
    view.engine.setNodeDisplayMatrices(new Map([['node/shell', displayMatrix(shellAssembled, [100, 0, 0])]]));
    const clipAfter = view.getSectionClip()!;
    expect(clipAfter.poseRevision).toBe(clipBefore.poseRevision);
    expect(clipAfter.poseRevision).toBeLessThan(view.engine.poseRevision);

    // Queries MUST NOT treat the lagging clip.poseRevision as stale; occlusion reflects the moved shell immediately.
    expect(view.keepsPoint('node/body', new THREE.Vector3(0, 0, -0.01))).toBe(true);
    expect(view.nearestVisibleSurface(ray)!.z).toBeCloseTo(-0.01, 6); // body now exposed

    // Move shell back: occlusion returns immediately.
    view.engine.setNodeDisplayMatrices(new Map([['node/shell', shellAssembled.clone()]]));
    expect(view.nearestVisibleSurface(ray)!.z).toBeCloseTo(0.02, 6);
  });
});

describe('SceneView.sectionKeepsEntity and fixed IA-04 depth contrast (P0-4)', () => {
  it('returns true / false / null cleanly across partial clip, full clip, target switch, clear, and invalid ids', () => {
    const view = createView(barPreview());
    view.setSectionClip({ nodeId: 'node/bar', localOriginMm: [6, 0, 0], localNormal: [1, 0, 0] });

    // Partial retention of long edge [0, 10] mm even though click point x = 2 mm is clipped.
    expect(view.keepsPoint('node/bar', new THREE.Vector3(0.002, 0, 0.004))).toBe(false);
    expect(view.sectionKeepsEntity('node/bar', 'edge', 'entity/bar/edge/e-long')).toBe(true);
    expect(view.sectionKeepsEntity('node/bar', 'edge', 'entity/bar/edge/e-left')).toBe(false);
    expect(view.sectionKeepsEntity('node/bar', 'face', 'entity/bar/face/f-top')).toBe(true);
    expect(view.sectionKeepsEntity('node/bar', 'face', 'entity/bar/face/f-left')).toBe(false);
    expect(view.sectionKeepsEntity('node/bar', 'vertex', 'entity/bar/vertex/v-left')).toBe(false);
    expect(view.sectionKeepsEntity('node/bar', 'vertex', 'entity/bar/vertex/v-right')).toBe(true);

    // Non-target sibling stays retained.
    expect(view.sectionKeepsEntity('node/sibling', 'edge', 'entity/sibling/edge/e-front')).toBe(true);

    // Push past x = 11 mm: entire long edge and top face are clipped.
    view.setSectionClip({ nodeId: 'node/bar', localOriginMm: [11, 0, 0], localNormal: [1, 0, 0] });
    expect(view.sectionKeepsEntity('node/bar', 'edge', 'entity/bar/edge/e-long')).toBe(false);
    expect(view.sectionKeepsEntity('node/bar', 'face', 'entity/bar/face/f-top')).toBe(false);

    // Switch target to sibling: bar is no longer clipped; sibling is now clipped.
    view.setSectionClip({ nodeId: 'node/sibling', localOriginMm: [10, 0, 0], localNormal: [1, 0, 0] });
    expect(view.sectionKeepsEntity('node/bar', 'edge', 'entity/bar/edge/e-long')).toBe(true);
    expect(view.sectionKeepsEntity('node/sibling', 'edge', 'entity/sibling/edge/e-front')).toBe(false);

    // Clear section: both valid entities return true; invalid identities still return null.
    view.clearSectionClip();
    expect(view.sectionKeepsEntity('node/sibling', 'edge', 'entity/sibling/edge/e-front')).toBe(true);
    expect(view.sectionKeepsEntity('node/bar', 'edge', 'entity/bar/edge/does-not-exist')).toBeNull();
    expect(view.sectionKeepsEntity('node/bar', 'face', 'entity/bar/edge/e-long')).toBeNull();
    expect(view.sectionKeepsEntity('node/missing', 'edge', 'entity/bar/edge/e-long')).toBeNull();

    // Node hiding is separate from section retention: hidden node still reports sectionKeepsEntity === true,
    // while nearestVisibleSurface excludes hidden nodes and entity highlights (`addMark`).
    view.addMark('node/bar', 'entity/bar/face/f-top', '#ff5c5c');
    setOrthoTopDown(view, 10);
    const barRay = new THREE.Ray(new THREE.Vector3(0.005, 0.001, 1), new THREE.Vector3(0, 0, -1));
    expect(view.nearestVisibleSurface(barRay)!.z).toBeCloseTo(0.004, 6);
    view.engine.setNodeVisible('node/bar', false);
    expect(view.sectionKeepsEntity('node/bar', 'edge', 'entity/bar/edge/e-long')).toBe(true);
    expect(view.nearestVisibleSurface(barRay)).toBeNull();
  });

  it('reproduces the fixed orthographic (0,0,1)->(0,0,0) depth contrast at 0, 0.5e-6, and 2e-6 m via SceneView.nearestVisibleSurface', () => {
    const origin = new THREE.Vector3(0, 0, 1);
    const dir = new THREE.Vector3(0, 0, -1);
    const anchor = new THREE.Vector3(0, 0, 0);
    const anchorT = anchor.clone().sub(origin).dot(dir);
    const ray = new THREE.Ray(origin, dir);

    const runCase = (surfaceZM: number) => {
      const part: PreviewPart = {
        key: 'k-plate',
        definitionId: 'plate',
        positions: new Float32Array(quadVertices(-10, 10, -10, 10, surfaceZM * 1000, true)),
        normals: new Float32Array(6 * 3).fill(0),
        indices: new Uint32Array([0, 1, 2, 3, 4, 5]),
        edgePositions: new Float32Array(0),
        edgeIndices: new Uint32Array(0),
        vertexPositions: new Float32Array(0),
        vertexIds: [],
        faceGroups: [{ entity_id: 'entity/plate/face/f-0', first_index: 0, index_count: 6 }],
        edgeGroups: [],
        solidEntityId: 'entity/plate/solid/s-1',
      };
      const view = createView({
        parts: new Map([['k-plate', part]]),
        nodes: [{ nodeId: 'node/plate', partKey: 'k-plate', definitionId: 'plate', displayName: 'plate', transform: IDENTITY, occurrenceKey: 'occ/plate', definitionBindingKey: 'def/plate@k-plate' }],
        missing: [],
      });
      setOrthoTopDown(view, 10, 1);
      const surface = view.nearestVisibleSurface(ray)!;
      const surfaceT = surface.clone().sub(origin).dot(dir);
      const diff = anchorT - surfaceT;
      return { z: surface.z, diff, visible: diff <= ANNOTATION_SAME_DEPTH_TOLERANCE_M };
    };

    const c0 = runCase(0);
    const cHalf = runCase(0.5e-6);
    const cTwo = runCase(2e-6);
    expect(c0.visible).toBe(true);
    expect(cHalf.visible).toBe(true);
    expect(cTwo.visible).toBe(false);
    expect(c0.diff).toBeCloseTo(0, 10);
    expect(cHalf.diff).toBeCloseTo(0.5e-6, 10);
    expect(cTwo.diff).toBeCloseTo(2e-6, 10);
  });

  it('matches native picking and occlusion after MeshBVH and LineSegmentsBVH boundsTrees are built', () => {
    const view = createView(barPreview());
    setOrthoTopDown(view, 25);

    // Eagerly construct indirect BVHs matching src/scene/bvh.ts idle build.
    view.engine.modelRoot.traverse((object) => {
      if (object instanceof THREE.Mesh && object.name === 'cad-faces') {
        object.geometry.boundsTree = new MeshBVH(object.geometry, { indirect: true });
      } else if (object instanceof THREE.LineSegments && object.name === 'cad-edge-pick') {
        object.geometry.boundsTree = new LineSegmentsBVH(object.geometry, { indirect: true });
      }
    });

    view.setSectionClip({ nodeId: 'node/bar', localOriginMm: [0, 0, 0], localNormal: [1, 0, 0] });
    view.setSelectionMode('edge');

    // Cross-plane [-0.5, +0.5] mm edge at 0.1 mm on clipped side still resolves to clipped endpoint x = 0 via LineSegmentsBVH.
    const nearClipped = pointerAtWorld(view, new THREE.Vector3(-0.0001, -0.005, 0.004));
    const picked = view.pick(nearClipped);
    const cand = firstCandidate(view, nearClipped);
    expect(picked).not.toBeNull();
    expect(picked!.entityId).toBe('entity/bar/edge/e-cross');
    expect(picked!.hit!.localCadPointMm[0]).toBeCloseTo(0, 6);
    expect(cand!.entityId).toBe('entity/bar/edge/e-cross');
    expect(cand!.hit!.localCadPointMm[0]).toBeCloseTo(0, 6);

    // Clipped face returns null on clipped side and visible surface on kept side via MeshBVH.
    const clippedRay = new THREE.Ray(new THREE.Vector3(-0.001, 0.001, 1), new THREE.Vector3(0, 0, -1));
    const keptRay = new THREE.Ray(new THREE.Vector3(0.005, 0.001, 1), new THREE.Vector3(0, 0, -1));
    expect(view.nearestVisibleSurface(clippedRay)).toBeNull();
    expect(view.nearestVisibleSurface(keptRay)!.z).toBeCloseTo(0.004, 6);
  });
});
