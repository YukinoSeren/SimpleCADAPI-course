// S-02 acceptance on the real BRepRenderer and SceneView: single-target ClippingGroup isolation,
// independent section/explode unbatch reasons, same-frame display-matrix tracking, LOD/theme
// preservation, target switching, and reload/clear cleanup.

import * as THREE from 'three';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClippingGroup, MeshStandardNodeMaterial } from 'three/webgpu';

import type { PreviewData, PreviewPart, PreviewTransform } from '../../lib/preview';
import { CAD_TO_GLTF } from '../cad-three';
import { LineMaterial } from '../fat-lines';
import type { SectionClipState } from '../section-clip';

vi.mock('three/webgpu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('three/webgpu')>();
  class FakeRenderer {
    domElement = {
      style: {} as Record<string, string>, clientWidth: 640, clientHeight: 480,
      addEventListener() {}, removeEventListener() {}, remove() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 480 }),
    };
    backend = { isWebGPUBackend: true };
    init = () => new Promise<void>(() => {});
    setClearColor() {}
    getClearColor(color: THREE.Color) { return color; }
    getClearAlpha() { return 1; }
    setPixelRatio() {}
    getPixelRatio() { return 1; }
    setSize() {}
    getSize(target: THREE.Vector2) { return target.set(640, 480); }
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
    _movePrev = new THREE.Vector2();
    _moveCurr = new THREE.Vector2();
    _lastAngle = 0;
    _zoomStart = new THREE.Vector2();
    _zoomEnd = new THREE.Vector2();
    _panStart = new THREE.Vector2();
    _panEnd = new THREE.Vector2();
    update() {}
    handleResize() {}
    dispose() {}
  },
}));

const { BRepRenderer } = await import('./brep-renderer');
const { SceneView } = await import('../scene-view');
type Renderer = InstanceType<typeof BRepRenderer>;

beforeAll(() => {
  const context = new Proxy({}, { get: () => () => {} });
  vi.stubGlobal('window', { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, getContext: () => context }) });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});
afterAll(() => { vi.unstubAllGlobals(); });

const identity: PreviewTransform = { origin: [0, 0, 0], x_axis: [1, 0, 0], y_axis: [0, 1, 0], z_axis: [0, 0, 1] };
const shiftedBlock: PreviewTransform = { origin: [60, 0, 0], x_axis: [1, 0, 0], y_axis: [0, 1, 0], z_axis: [0, 0, 1] };
const turnedCopy: PreviewTransform = { origin: [30, 0, 0], x_axis: [0, 1, 0], y_axis: [-1, 0, 0], z_axis: [0, 0, 1] };

function makePart(key: string, scale = 1): PreviewPart {
  const s = 0.02 * scale;
  return {
    key,
    definitionId: `def-${key}`,
    positions: new Float32Array([0, 0, 0, s, 0, 0, 0, s, 0]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    indices: new Uint32Array([0, 1, 2]),
    edgePositions: new Float32Array([0, 0, 0, s, 0, 0]),
    edgeIndices: new Uint32Array([0, 1]),
    vertexPositions: new Float32Array([0, 0, 0]),
    vertexIds: [`${key}/vertex/1`],
    faceGroups: [{ entity_id: `${key}/face/1`, first_index: 0, index_count: 3 }],
    edgeGroups: [{ entity_id: `${key}/edge/1`, first_index: 0, index_count: 2 }],
    solidEntityId: `${key}/solid/1`,
  };
}

function tubeAndBoltsPreview(): PreviewData {
  return {
    parts: new Map([['tube', makePart('tube')], ['bolt', makePart('bolt')]]),
    nodes: [
      { nodeId: 'node/scene/tube', partKey: 'tube', definitionId: 'def-tube', displayName: 'tube', transform: identity },
      { nodeId: 'node/scene/bolt-a', partKey: 'bolt', definitionId: 'def-bolt', displayName: 'bolt a', transform: shiftedBlock },
      { nodeId: 'node/scene/bolt-b', partKey: 'bolt', definitionId: 'def-bolt', displayName: 'bolt b', transform: turnedCopy },
    ],
    missing: [],
  };
}

function exploded(assembled: THREE.Matrix4, offsetMm: [number, number, number]): THREE.Matrix4 {
  const shift = new THREE.Vector3(...offsetMm).applyMatrix4(CAD_TO_GLTF);
  return new THREE.Matrix4().makeTranslation(shift.x, shift.y, shift.z).multiply(assembled);
}

function findMeshAndEdge(renderer: Renderer, nodeId: string) {
  let faces: THREE.Mesh | null = null;
  let edges: THREE.Object3D | null = null;
  let clipGroup: ClippingGroup | null = null;
  renderer.nodeObject(nodeId)!.traverse((child) => {
    if (child instanceof ClippingGroup) clipGroup = child;
    if (child.name === 'cad-faces' && child instanceof THREE.Mesh) faces = child;
    if (child.name === 'cad-edge-visual') edges = child;
  });
  return {
    faces: faces as THREE.Mesh | null,
    edges: edges as (THREE.Object3D & { material: LineMaterial }) | null,
    clipGroup: clipGroup as ClippingGroup | null,
  };
}

function instancedFaceCount(renderer: Renderer): number {
  return renderer.modelRoot.children
    .filter((child): child is THREE.InstancedMesh => child instanceof THREE.InstancedMesh && child.name === 'cad-instanced-faces')
    .reduce((sum, mesh) => sum + mesh.count, 0);
}

function createRenderer() {
  const host = { clientWidth: 640, clientHeight: 480, append() {}, addEventListener() {} } as unknown as HTMLElement;
  const renderer = new BRepRenderer(host, { ssao: false });
  const pipeline = { frames: 0, render() { this.frames++; } };
  (renderer as unknown as { pipeline: unknown }).pipeline = pipeline;
  renderer.loadPreview(tubeAndBoltsPreview());
  return { renderer, pipeline };
}

describe('BRepRenderer single-target section clipping (S-02)', () => {
  let renderer: Renderer;
  let pipeline: { frames: number };

  beforeEach(() => ({ renderer, pipeline } = createRenderer()));

  it('clips only the target part with cloned DoubleSide/AO face and unbiased edge materials while keeping siblings untouched', () => {
    const beforeTube = findMeshAndEdge(renderer, 'node/scene/tube');
    const beforeBoltA = findMeshAndEdge(renderer, 'node/scene/bolt-a');
    const origTubeFace = beforeTube.faces!.material as MeshStandardNodeMaterial;
    const origTubeEdge = beforeTube.edges!.material;
    const origBoltFace = beforeBoltA.faces!.material as MeshStandardNodeMaterial;
    const origBoltEdge = beforeBoltA.edges!.material;

    const events: (SectionClipState | null)[] = [];
    renderer.onSectionClipChanged((state) => events.push(state));

    const state = renderer.setSectionClip({
      nodeId: 'node/scene/tube',
      localOriginMm: [0, 0, 30],
      localNormal: [0, 0, 1],
    });

    expect(state.nodeId).toBe('node/scene/tube');
    expect(state.planeWorld.normal.z).toBeCloseTo(1, 12);
    expect(state.planeWorld.constant).toBeCloseTo(-0.03, 12);
    expect(events).toHaveLength(1);

    const afterTube = findMeshAndEdge(renderer, 'node/scene/tube');
    const afterBoltA = findMeshAndEdge(renderer, 'node/scene/bolt-a');

    // Target has its own ClippingGroup and cloned DoubleSide+AO face & edge materials.
    expect(afterTube.clipGroup).toBeTruthy();
    expect(afterTube.clipGroup!.clippingPlanes).toHaveLength(1);
    expect(afterTube.clipGroup!.clippingPlanes[0].constant).toBeCloseTo(-0.03, 12);
    const clonedFace = afterTube.faces!.material as MeshStandardNodeMaterial;
    expect(clonedFace).not.toBe(origTubeFace);
    expect(clonedFace.side).toBe(THREE.DoubleSide);
    expect(clonedFace.visible).toBe(true);
    expect(clonedFace.mrtNode).toBeTruthy();
    expect(afterTube.edges!.material).not.toBe(origTubeEdge);
    expect((afterTube.edges!.material as unknown as { edgeDepthBias: number }).edgeDepthBias).toBe(0.0004);

    // Sibling nodes remain unclipped and still share the original batch and materials.
    expect(afterBoltA.clipGroup).toBeNull();
    expect(afterBoltA.faces!.material).toBe(origBoltFace);
    expect(afterBoltA.edges!.material).toBe(origBoltEdge);
    expect(instancedFaceCount(renderer)).toBe(2);
  });

  it('unbatches instanced target before cloning, switches targets cleanly, and re-batches on clear while preserving explode unbatching', () => {
    // Initially bolt-a and bolt-b share an InstancedMesh (count = 2).
    expect(instancedFaceCount(renderer)).toBe(2);

    // Clipping bolt-a unbatches it with visible cloned materials.
    renderer.setSectionClip({ nodeId: 'node/scene/bolt-a', localOriginMm: [0, 0, 5], localNormal: [0, 0, 1] });
    expect(instancedFaceCount(renderer)).toBe(0);
    const boltAClipped = findMeshAndEdge(renderer, 'node/scene/bolt-a');
    expect(boltAClipped.clipGroup).toBeTruthy();
    expect((boltAClipped.faces!.material as MeshStandardNodeMaterial).visible).toBe(true);

    // Switching target to bolt-b restores bolt-a and clips bolt-b.
    renderer.setSectionClip({ nodeId: 'node/scene/bolt-b', localOriginMm: [0, 0, 5], localNormal: [1, 0, 0] });
    expect(findMeshAndEdge(renderer, 'node/scene/bolt-a').clipGroup).toBeNull();
    expect(findMeshAndEdge(renderer, 'node/scene/bolt-b').clipGroup).toBeTruthy();

    // Register explode unbatch reason on both bolts, then clear section: explode stays unbatched!
    renderer.setUnbatchNodes('explode', new Set(['node/scene/bolt-a', 'node/scene/bolt-b']));
    renderer.clearSectionClip();
    expect(renderer.getSectionClip()).toBeNull();
    expect(findMeshAndEdge(renderer, 'node/scene/bolt-b').clipGroup).toBeNull();
    expect(instancedFaceCount(renderer)).toBe(0);
    expect((findMeshAndEdge(renderer, 'node/scene/bolt-a').faces!.material as THREE.Material).visible).toBe(true);
    expect((findMeshAndEdge(renderer, 'node/scene/bolt-b').faces!.material as THREE.Material).visible).toBe(true);

    // Clearing explode finally re-batches both bolts back into one InstancedMesh.
    renderer.clearUnbatchReason('explode');
    expect(instancedFaceCount(renderer)).toBe(2);
  });

  it('updates planeWorld synchronously in the same frame when display matrices change or reset', () => {
    const target = 'node/scene/bolt-b';
    renderer.setSectionClip({ nodeId: target, localOriginMm: [5, 0, 0], localNormal: [1, 0, 0] });

    // bolt-b is turned +90 deg about CAD Z at (30, 0, 0) mm -> local +X is world +Y, cut at y = 5 mm.
    expect(renderer.getSectionClip()!.planeWorld.normal.y).toBeCloseTo(1, 12);
    expect(renderer.getSectionClip()!.planeWorld.constant).toBeCloseTo(-0.005, 12);

    const observedInPoseListener: { frames: number; constant: number; poseRevision: number }[] = [];
    renderer.onDisplayMatrixChanged(() => {
      const snap = renderer.getSectionClip()!;
      observedInPoseListener.push({
        frames: pipeline.frames,
        constant: snap.planeWorld.constant,
        poseRevision: snap.poseRevision,
      });
    });

    // Move bolt-b by (0, +20, 0) mm in assembly axes -> cut moves to y = 25 mm before next render.
    const assembled = renderer.getNodeAssembledMatrix(target)!;
    const framesBefore = pipeline.frames;
    renderer.setNodeDisplayMatrices(new Map([[target, exploded(assembled, [0, 20, 0])]]));

    expect(observedInPoseListener).toHaveLength(1);
    expect(observedInPoseListener[0].frames).toBe(framesBefore);
    expect(observedInPoseListener[0].constant).toBeCloseTo(-0.025, 12);
    expect(observedInPoseListener[0].poseRevision).toBe(renderer.poseRevision);
    expect(findMeshAndEdge(renderer, target).clipGroup!.clippingPlanes[0].constant).toBeCloseTo(-0.025, 12);

    // Moving an unrelated node leaves section revision untouched.
    const revBeforeUnrelated = renderer.getSectionClip()!.revision;
    const tubeAssembled = renderer.getNodeAssembledMatrix('node/scene/tube')!;
    renderer.setNodeDisplayMatrices(new Map([['node/scene/tube', exploded(tubeAssembled, [0, 0, 10])]]));
    expect(renderer.getSectionClip()!.revision).toBe(revBeforeUnrelated);

    // Resetting display matrices is idempotent: same nodeObject keeps its cloned materials and updates planeWorld.
    const clippedBeforeReset = findMeshAndEdge(renderer, target);
    const faceMatBeforeReset = clippedBeforeReset.faces!.material;
    renderer.resetNodeDisplayMatrices();
    expect(renderer.getSectionClip()).not.toBeNull();
    expect(renderer.getSectionClip()!.planeWorld.constant).toBeCloseTo(-0.005, 12);
    expect(findMeshAndEdge(renderer, target).clipGroup!.clippingPlanes[0].constant).toBeCloseTo(-0.005, 12);
    expect(findMeshAndEdge(renderer, target).faces!.material).toBe(faceMatBeforeReset);
  });

  it('preserves clipping materials across LOD swapPart and updates edge colors across setTheme', () => {
    renderer.setSectionClip({ nodeId: 'node/scene/tube', localOriginMm: [0, 0, 10], localNormal: [0, 0, 1] });
    const before = findMeshAndEdge(renderer, 'node/scene/tube');
    const clonedFace = before.faces!.material;
    const clonedEdge = before.edges!.material;

    const swap = renderer as unknown as { swapPart(key: string, part: PreviewPart, level: number): void; geometryChanged(): void };
    swap.swapPart('tube', makePart('tube', 2), 2);
    swap.geometryChanged();

    const afterLod = findMeshAndEdge(renderer, 'node/scene/tube');
    expect(afterLod.clipGroup).toBeTruthy();
    expect(afterLod.faces!.material).toBe(clonedFace);
    expect(afterLod.edges!.material).toBe(clonedEdge);
    expect(afterLod.faces!.geometry.getAttribute('position').array[3]).toBeCloseTo(0.04, 6);

    // Theme change updates cloned edge material and keeps restored edges synchronized on clear.
    renderer.setTheme('light');
    expect(afterLod.edges!.material.color.getHexString()).not.toBe('3a414d');
    const lightHex = afterLod.edges!.material.color.getHexString();
    renderer.clearSectionClip();
    expect(findMeshAndEdge(renderer, 'node/scene/tube').edges!.material.color.getHexString()).toBe(lightHex);
  });

  it('re-unbatches and re-attaches when two identical tubes reload through clearSceneObjects (loadScene / preview), and clears only when target disappears', async () => {
    const notifications: (SectionClipState | null)[] = [];
    renderer.onSectionClipChanged((state) => notifications.push(state));

    // Scene with two identical tubes sharing one part definition (`INSTANCE_MIN = 2`).
    const twoTubesPreview = (): PreviewData => ({
      parts: new Map([['tube', makePart('tube')]]),
      nodes: [
        { nodeId: 'node/scene/tube-a', partKey: 'tube', definitionId: 'def-tube', displayName: 'tube a', transform: identity },
        { nodeId: 'node/scene/tube-b', partKey: 'tube', definitionId: 'def-tube', displayName: 'tube b', transform: shiftedBlock },
      ],
      missing: [],
    });

    renderer.loadPreview(twoTubesPreview());
    expect(instancedFaceCount(renderer)).toBe(2);

    // Clip tube-a; tube-a leaves the batch, tube-b stays unclipped.
    renderer.setSectionClip({ nodeId: 'node/scene/tube-a', localOriginMm: [0, 0, 10], localNormal: [0, 0, 1] });
    expect(instancedFaceCount(renderer)).toBe(0);
    const oldTubeAObject = renderer.nodeObject('node/scene/tube-a');
    expect(findMeshAndEdge(renderer, 'node/scene/tube-a').clipGroup).toBeTruthy();
    expect(findMeshAndEdge(renderer, 'node/scene/tube-b').clipGroup).toBeNull();

    // 1. Reload via loadScene (goes through clearSceneObjects, which clears unbatchReasons!).
    const sceneManifest = {
      schema_version: '2.0',
      nodes: [
        { node_id: 'node/scene/tube-a', parent_node_id: null, display_name: 'tube a', node_kind: 'part', definition_id: 'def-tube', definition_kind: 'single_solid', component_id: null, instance_id: null, transform: identity, geometry_asset_id: null, entity_asset_id: null, material_id: null, properties: {} },
        { node_id: 'node/scene/tube-b', parent_node_id: null, display_name: 'tube b', node_kind: 'part', definition_id: 'def-tube', definition_kind: 'single_solid', component_id: null, instance_id: null, transform: shiftedBlock, geometry_asset_id: null, entity_asset_id: null, material_id: null, properties: {} },
      ],
      geometry_assets: [],
      entity_assets: [],
    };
    const encode = (obj: unknown) => new TextEncoder().encode(JSON.stringify(obj));
    await renderer.loadScene({ 'scene.json': encode(sceneManifest) });

    // Target still exists -> re-unbatched & re-attached onto the new nodeObject; sibling stays unclipped.
    expect(renderer.getSectionClip()?.nodeId).toBe('node/scene/tube-a');
    expect(renderer.nodeObject('node/scene/tube-a')).not.toBe(oldTubeAObject);
    expect(findMeshAndEdge(renderer, 'node/scene/tube-a').clipGroup).toBeTruthy();
    expect(findMeshAndEdge(renderer, 'node/scene/tube-b').clipGroup).toBeNull();

    // 2. First loadPreview after loadScene ALSO goes through clearSceneObjects (clearing unbatchReasons).
    // Two identical tubes must NOT batch tube-a back into InstancedMesh; only tube-a is clipped.
    renderer.loadPreview(twoTubesPreview());
    expect(renderer.getSectionClip()?.nodeId).toBe('node/scene/tube-a');
    expect(instancedFaceCount(renderer)).toBe(0);
    expect(findMeshAndEdge(renderer, 'node/scene/tube-a').clipGroup).toBeTruthy();
    expect((findMeshAndEdge(renderer, 'node/scene/tube-a').faces!.material as MeshStandardNodeMaterial).visible).toBe(true);
    expect(findMeshAndEdge(renderer, 'node/scene/tube-b').clipGroup).toBeNull();

    // 3. Switching to a different model where tube-a is absent clears section clip and ONLY section unbatch reason,
    // preserving explode unbatching across the preview reload.
    renderer.setUnbatchNodes('explode', new Set(['node/scene/bolt-a', 'node/scene/bolt-b']));
    notifications.length = 0;
    renderer.loadPreview(tubeAndBoltsPreview());
    expect(renderer.getSectionClip()).toBeNull();
    expect(notifications).toEqual([null]);
    expect(findMeshAndEdge(renderer, 'node/scene/tube').clipGroup).toBeNull();
    // `explode` unbatch reason survived the preview reload per E-03 / PR #9.
    expect(instancedFaceCount(renderer)).toBe(0);

    // 4. Clear scene drops active section clip as well.
    renderer.setSectionClip({ nodeId: 'node/scene/tube', localOriginMm: [0, 0, 10], localNormal: [0, 0, 1] });
    notifications.length = 0;
    renderer.clearScene();
    expect(renderer.getSectionClip()).toBeNull();
    expect(notifications).toEqual([null]);
  });

  it('rejects unknown nodes or invalid normals without mutating the current clip', () => {
    const active = renderer.setSectionClip({ nodeId: 'node/scene/tube', localOriginMm: [0, 0, 10], localNormal: [0, 0, 1] });
    expect(() => renderer.setSectionClip({ nodeId: 'node/missing', localOriginMm: [0, 0, 0], localNormal: [0, 0, 1] })).toThrow(/node\/missing/);
    expect(() => renderer.setSectionClip({ nodeId: 'node/scene/tube', localOriginMm: [0, 0, 0], localNormal: [0, 0, 0] })).toThrow(/non-zero/i);
    expect(renderer.getSectionClip()!.revision).toBe(active.revision);
    expect(renderer.getSectionClip()!.nodeId).toBe('node/scene/tube');
  });

  it('exposes the full S-02 API cleanly through SceneView delegation', () => {
    const host = { clientWidth: 640, clientHeight: 480, append() {}, addEventListener() {} } as unknown as HTMLElement;
    const view = new SceneView(host, { interactive: false, ssao: false });
    view.loadPreview(tubeAndBoltsPreview());

    const states: (SectionClipState | null)[] = [];
    const unsubscribe = view.onSectionClipChanged((state) => states.push(state));

    const applied = view.setSectionClip({ nodeId: 'node/scene/tube', localOriginMm: [0, 0, 20], localNormal: [0, 0, 1] });
    expect(view.getSectionClip()?.nodeId).toBe('node/scene/tube');
    expect(applied.planeWorld.constant).toBeCloseTo(-0.02, 12);

    const synced = view.syncSectionTransform('node/scene/tube');
    expect(synced?.planeWorld.constant).toBeCloseTo(-0.02, 12);

    view.clearSectionClip();
    expect(view.getSectionClip()).toBeNull();
    expect(states.map((s) => s?.nodeId ?? null)).toEqual(['node/scene/tube', 'node/scene/tube', null]);

    unsubscribe();
    view.dispose();
  });
});
