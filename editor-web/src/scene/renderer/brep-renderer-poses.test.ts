// E-03 acceptance on the real BRepRenderer: assembled and display matrices of fixed node ids, batches, a level-of-detail
// swap and the frame a pose change shows in.  The GPU and the page are stubbed (vitest runs in node); everything the
// renderer does with the scene graph is its own code.

import * as THREE from 'three';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DisplayMatrixChangeEvent } from '../../lib/inspection-contracts';
import type { PreviewData, PreviewPart, PreviewTransform } from '../../lib/preview';
import { CAD_TO_GLTF, placementMatrix } from '../cad-three';
import { SceneLayerHost, type LayerViewLike } from '../layers/layer-host';

vi.mock('three/webgpu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('three/webgpu')>();
  class FakeRenderer {
    domElement = {
      style: {} as Record<string, string>, clientWidth: 0, clientHeight: 0,
      addEventListener() {}, removeEventListener() {}, remove() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
    };
    backend = { isWebGPUBackend: true };
    init = () => new Promise<void>(() => {}); // never ready: the test drives frames itself
    setClearColor() {}
    getClearColor(color: THREE.Color) { return color; }
    getClearAlpha() { return 1; }
    setPixelRatio() {}
    getPixelRatio() { return 1; }
    setSize() {}
    getSize(target: THREE.Vector2) { return target.set(200, 200); }
    getDrawingBufferSize(target: THREE.Vector2) { return target.set(200, 200); }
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
    update() {}
    handleResize() {}
    dispose() {}
  },
}));

const { BRepRenderer } = await import('./brep-renderer');
type Renderer = InstanceType<typeof BRepRenderer>;

beforeAll(() => {
  const context = new Proxy({}, { get: () => () => {} });
  vi.stubGlobal('window', { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, getContext: () => context }) });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});
afterAll(() => { vi.unstubAllGlobals(); });

const identity: PreviewTransform = { origin: [0, 0, 0], x_axis: [1, 0, 0], y_axis: [0, 1, 0], z_axis: [0, 0, 1] };
/** Turned +90 degrees about CAD Z and moved to (30, 0, 0) mm. */
const turned: PreviewTransform = { origin: [30, 0, 0], x_axis: [0, 1, 0], y_axis: [-1, 0, 0], z_axis: [0, 0, 1] };

/** A one-triangle part with one face and one edge, in glTF metres. */
function part(key: string, scale = 1): PreviewPart {
  const s = 0.01 * scale;
  return {
    key, definitionId: `def-${key}`,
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

/** Two bolts share one part (drawn as a batch), the plate has its own. */
function preview(): PreviewData {
  return {
    parts: new Map([['bolt', part('bolt')], ['plate', part('plate')]]),
    nodes: [
      { nodeId: 'node/pair/bolt-a', partKey: 'bolt', definitionId: 'def-bolt', displayName: 'bolt a', transform: identity },
      { nodeId: 'node/pair/bolt-b', partKey: 'bolt', definitionId: 'def-bolt', displayName: 'bolt b', transform: turned },
      { nodeId: 'node/pair/plate', partKey: 'plate', definitionId: 'def-plate', displayName: 'plate', transform: identity },
    ],
    missing: [],
  };
}

/** T(F d) B: the display matrix of an explode offset d (CAD mm, root axes), as explode-pose.ts builds it. */
function exploded(assembled: THREE.Matrix4, offsetMm: [number, number, number]): THREE.Matrix4 {
  const shift = new THREE.Vector3(...offsetMm).applyMatrix4(CAD_TO_GLTF);
  return new THREE.Matrix4().makeTranslation(shift.x, shift.y, shift.z).multiply(assembled);
}

function instancedNodes(renderer: Renderer): { faces: number; edges: number; objects: THREE.Object3D[] } {
  const objects = renderer.modelRoot.children.filter((child) => child.name === 'cad-instanced-faces' || (child.name === 'cad-edge-visual' && child.parent === renderer.modelRoot));
  const faces = objects.filter((o) => o instanceof THREE.InstancedMesh).reduce((n, o) => n + (o as THREE.InstancedMesh).count, 0);
  return { faces, edges: objects.length - objects.filter((o) => o instanceof THREE.InstancedMesh).length, objects };
}

/** Whether a node's own faces are drawn (false: a batch draws them). */
function drawsOwnFaces(renderer: Renderer, nodeId: string): boolean {
  let visible = false;
  renderer.nodeObject(nodeId)!.traverse((child) => {
    if (child.name === 'cad-faces') visible = ((child as THREE.Mesh).material as THREE.Material).visible;
  });
  return visible;
}

function facesOf(renderer: Renderer, nodeId: string): THREE.BufferGeometry | null {
  let faces: THREE.BufferGeometry | null = null;
  renderer.nodeObject(nodeId)!.traverse((child) => { if (child.name === 'cad-faces') faces = (child as THREE.Mesh).geometry; });
  return faces;
}

/** Run one frame of the render loop; returns how many frames the pipeline has drawn. */
function frame(renderer: Renderer, pipeline: { frames: number }): number {
  (renderer as unknown as { render(): void }).render();
  return pipeline.frames;
}

function setUp(): { renderer: Renderer; pipeline: { frames: number }; events: DisplayMatrixChangeEvent[] } {
  const host = { clientWidth: 0, clientHeight: 0, append() {}, addEventListener() {} } as unknown as HTMLElement;
  const renderer = new BRepRenderer(host, { ssao: false });
  const pipeline = { frames: 0, render() { this.frames++; } };
  (renderer as unknown as { pipeline: unknown }).pipeline = pipeline;
  const events: DisplayMatrixChangeEvent[] = [];
  renderer.onDisplayMatrixChanged((event) => events.push(event));
  renderer.loadPreview(preview());
  return { renderer, pipeline, events };
}

describe('BRepRenderer assembled and display matrices', () => {
  let renderer: Renderer;
  let pipeline: { frames: number };
  let events: DisplayMatrixChangeEvent[];
  beforeEach(() => ({ renderer, pipeline, events } = setUp()));

  it('loads every node at its assembled pose and reports the load as a full reset', () => {
    expect(events).toEqual([{ nodeIds: [], poseRevision: renderer.poseRevision }]);
    for (const [nodeId, transform] of [['node/pair/bolt-a', identity], ['node/pair/bolt-b', turned], ['node/pair/plate', identity]] as const) {
      expect(renderer.getNodeAssembledMatrix(nodeId)!.elements).toEqual(placementMatrix(transform).elements);
      expect(renderer.getNodeDisplayMatrix(nodeId)!.elements).toEqual(placementMatrix(transform).elements);
    }
    expect(renderer.getNodeDisplayMatrix('node/missing')).toBeNull();
    expect(renderer.getNodeAssembledMatrix('node/missing')).toBeNull();
    expect(instancedNodes(renderer).faces).toBe(2);
  });

  it('keeps the assembled matrix while the display matrix moves, and draws the moved bolt where it is displayed', () => {
    const bolt = 'node/pair/bolt-b';
    const assembled = renderer.getNodeAssembledMatrix(bolt)!;
    const display = exploded(assembled, [0, 7, 11]);
    events.length = 0;
    renderer.setNodeDisplayMatrices(new Map([[bolt, display]]));

    expect(renderer.getNodeAssembledMatrix(bolt)!.elements).toEqual(assembled.elements);
    expect(renderer.getNodeDisplayMatrix(bolt)!.elements).toEqual(display.elements);
    // the bolt's corner (12, 20, 30) mm in its own frame: assembled (10, 12, 30) mm, displayed (10, 19, 41) mm
    const local = new THREE.Vector3(12, 20, 30).applyMatrix4(CAD_TO_GLTF);
    const world = local.clone().applyMatrix4(renderer.nodeObject(bolt)!.matrixWorld).multiplyScalar(1000);
    expect([world.x, world.y, world.z].map((v) => +v.toFixed(9))).toEqual([10, 19, 41]);
    const assembledWorld = local.clone().applyMatrix4(assembled).applyMatrix4(renderer.modelRoot.matrixWorld).multiplyScalar(1000);
    expect([assembledWorld.x, assembledWorld.y, assembledWorld.z].map((v) => +v.toFixed(9))).toEqual([10, 12, 30]);
    // the other bolt did not move; the moved one left the batch and draws its own faces
    expect(renderer.getNodeDisplayMatrix('node/pair/bolt-a')!.elements).toEqual(placementMatrix(identity).elements);
    expect(drawsOwnFaces(renderer, bolt)).toBe(true);
    expect(instancedNodes(renderer).faces).toBe(0); // one bolt left: below the batch threshold
    expect(events).toEqual([{ nodeIds: [bolt], poseRevision: renderer.poseRevision }]);
  });

  it('returns to the exact assembled bits after many steps, and joins the batch again', () => {
    const bolt = 'node/pair/bolt-b';
    const assembled = renderer.getNodeAssembledMatrix(bolt)!;
    for (let step = 0; step < 50; step++) {
      renderer.setNodeDisplayMatrices(new Map([[bolt, exploded(assembled, [step * 0.1, 7 / (step + 1), -step])]]));
    }
    renderer.setNodeDisplayMatrices(new Map([[bolt, exploded(assembled, [0, 0, 0])]]));
    expect(renderer.getNodeDisplayMatrix(bolt)!.elements).toEqual(assembled.elements);
    expect(renderer.nodeObject(bolt)!.matrix.elements).toEqual(assembled.elements);
    expect(drawsOwnFaces(renderer, bolt)).toBe(false);
    expect(instancedNodes(renderer).faces).toBe(2);
  });

  it('refuses an unknown node or a broken matrix and changes nothing', () => {
    const before = renderer.poseRevision;
    const good = exploded(renderer.getNodeAssembledMatrix('node/pair/plate')!, [5, 0, 0]);
    events.length = 0;
    expect(() => renderer.setNodeDisplayMatrices(new Map([['node/pair/plate', good], ['node/missing', good]]))).toThrow(/node\/missing/);
    const nan = good.clone();
    nan.elements[12] = Number.NaN;
    expect(() => renderer.setNodeDisplayMatrices(new Map([['node/pair/plate', nan]]))).toThrow(/plate/);
    expect(() => renderer.setNodeDisplayMatrices(new Map([['node/pair/plate', new THREE.Matrix4().makeScale(0, 1, 1)]]))).toThrow(/plate/);
    expect(renderer.getNodeDisplayMatrix('node/pair/plate')!.elements).toEqual(placementMatrix(identity).elements);
    expect(renderer.poseRevision).toBe(before);
    expect(events).toEqual([]);
  });

  it('does not regroup per frame when the explode reason already holds the plan, and keeps it after the pose resets', () => {
    const plan = new Set(['node/pair/bolt-a', 'node/pair/bolt-b']);
    renderer.setUnbatchNodes('explode', plan);
    expect(instancedNodes(renderer).faces).toBe(0);
    const spy = vi.spyOn(renderer as unknown as { rebuildInstances(): void }, 'rebuildInstances');
    const assembled = renderer.getNodeAssembledMatrix('node/pair/bolt-a')!;
    for (let t = 1; t <= 10; t++) renderer.setNodeDisplayMatrices(new Map([['node/pair/bolt-a', exploded(assembled, [0, 0, t])]]));
    renderer.resetNodeDisplayMatrices();
    expect(spy).not.toHaveBeenCalled();
    expect(drawsOwnFaces(renderer, 'node/pair/bolt-a')).toBe(true);
    expect(events.at(-1)).toEqual({ nodeIds: [], poseRevision: renderer.poseRevision });
    // the section reason keeps its own set: clearing it leaves the explode reason and the displaced node alone
    renderer.setUnbatchNodes('section', new Set(['node/pair/plate']));
    renderer.setNodeDisplayMatrices(new Map([['node/pair/bolt-a', exploded(assembled, [0, 0, 3])]]));
    renderer.clearUnbatchReason('section');
    renderer.clearUnbatchReason('explode');
    expect(drawsOwnFaces(renderer, 'node/pair/bolt-a')).toBe(true); // still displaced
    expect(drawsOwnFaces(renderer, 'node/pair/bolt-b')).toBe(true); // alone: below the batch threshold
    renderer.resetNodeDisplayMatrices();
    expect(instancedNodes(renderer).faces).toBe(2);
  });

  it('keeps both matrices and the unbatched nodes through a finer level of detail', () => {
    const bolt = 'node/pair/bolt-b';
    const before = facesOf(renderer, bolt);
    const assembled = renderer.getNodeAssembledMatrix(bolt)!;
    const display = exploded(assembled, [0, 45, 0]);
    renderer.setUnbatchNodes('section', new Set(['node/pair/plate']));
    renderer.setNodeDisplayMatrices(new Map([[bolt, display]]));
    const revision = renderer.poseRevision;
    const geometryChanged = vi.fn();
    renderer.onGeometryChanged(geometryChanged);
    // the swap the kernel answer causes (updateLod): both bolts' part and the plate at level 2
    const swap = renderer as unknown as { swapPart(key: string, part: PreviewPart, level: number): void; geometryChanged(): void };
    swap.swapPart('bolt', part('bolt', 2), 2);
    swap.swapPart('plate', part('plate', 2), 2);
    swap.geometryChanged();

    expect(geometryChanged).toHaveBeenCalledOnce();
    expect(renderer.detailLevels.get('bolt')).toBe(2);
    expect(renderer.getNodeAssembledMatrix(bolt)!.elements).toEqual(assembled.elements);
    expect(renderer.getNodeDisplayMatrix(bolt)!.elements).toEqual(display.elements);
    expect(renderer.nodeObject(bolt)!.matrix.elements).toEqual(display.elements);
    expect(renderer.poseRevision).toBe(revision);
    expect(drawsOwnFaces(renderer, bolt)).toBe(true);
    expect(drawsOwnFaces(renderer, 'node/pair/plate')).toBe(true);
    expect(drawsOwnFaces(renderer, 'node/pair/bolt-a')).toBe(true); // alone in its part: no batch
    // the node draws the swapped faces
    expect(facesOf(renderer, bolt)).not.toBe(before);
    expect(facesOf(renderer, bolt)!.getAttribute('position').array[3]).toBeCloseTo(0.02, 9);
    // back at the assembled pose, the bolts share one batch of the finer faces again
    renderer.resetNodeDisplayMatrices();
    const batch = instancedNodes(renderer).objects.find((o) => o instanceof THREE.InstancedMesh) as THREE.InstancedMesh;
    expect(batch.count).toBe(2);
    expect(batch.geometry).toBe(facesOf(renderer, bolt));
  });

  it('notifies after the world matrices and the batches changed, before the frame that shows the pose, and layers follow in that frame', () => {
    const bolt = 'node/pair/bolt-b';
    const view: LayerViewLike = { engine: renderer, nodes: renderer.nodes, nodeObject: (id) => renderer.nodeObject(id) };
    const layers = new SceneLayerHost(view);
    const holder = layers.layer('probe').add({ key: 'pin', object: new THREE.Group(), anchor: { nodeId: bolt } }).holder;
    const closeTo = (actual: THREE.Matrix4, expected: THREE.Matrix4) => actual.elements.forEach((v, i) => expect(v).toBeCloseTo(expected.elements[i], 12));
    frame(renderer, pipeline);
    closeTo(holder.matrix, placementMatrix(turned));

    const display = exploded(renderer.getNodeAssembledMatrix(bolt)!, [0, 0, 20]);
    const seen: { frames: number; world: number[]; ownFaces: boolean }[] = [];
    renderer.onDisplayMatrixChanged(() => seen.push({
      frames: pipeline.frames,
      world: renderer.nodeObject(bolt)!.matrixWorld.elements.slice(),
      ownFaces: drawsOwnFaces(renderer, bolt),
    }));
    const framesBefore = pipeline.frames;
    renderer.setNodeDisplayMatrices(new Map([[bolt, display]]));
    const expectedWorld = renderer.modelRoot.matrixWorld.clone().multiply(display).elements;
    expect(seen).toHaveLength(1);
    expect(seen[0].frames).toBe(framesBefore); // no frame drawn between the change and the notification
    seen[0].world.forEach((value, i) => expect(value).toBeCloseTo(expectedWorld[i], 12));
    expect(seen[0].ownFaces).toBe(true);
    expect(holder.matrix.elements).not.toEqual(display.elements); // layers have not run yet

    // the next frame runs the layer sync, then draws: holder and node move in the same frame
    expect(frame(renderer, pipeline)).toBe(framesBefore + 1);
    closeTo(holder.matrix, display);
    layers.dispose();
  });

  it('reports a reload and a clear as full resets and drops the old display poses', () => {
    const bolt = 'node/pair/bolt-b';
    renderer.setNodeDisplayMatrices(new Map([[bolt, exploded(renderer.getNodeAssembledMatrix(bolt)!, [0, 9, 0])]]));
    events.length = 0;
    renderer.loadPreview(preview());
    expect(events).toEqual([{ nodeIds: [], poseRevision: renderer.poseRevision }]);
    expect(renderer.getNodeDisplayMatrix(bolt)!.elements).toEqual(placementMatrix(turned).elements);
    expect(instancedNodes(renderer).faces).toBe(2);
    renderer.clearScene();
    expect(events.at(-1)).toEqual({ nodeIds: [], poseRevision: renderer.poseRevision });
    expect(renderer.getNodeDisplayMatrix(bolt)).toBeNull();
    expect(() => renderer.setNodeDisplayMatrices(new Map([[bolt, new THREE.Matrix4()]]))).toThrow(/no node/);
  });
});
