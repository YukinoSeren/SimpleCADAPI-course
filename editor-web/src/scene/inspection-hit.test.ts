// E-04 acceptance on the real BRepRenderer and SceneView: shared hits on instances that share one mesh, the click's
// display pose against the part-local and assembled readings, the candidates a tool is offered against the hit it gets,
// one dispatch per click, and stale hits after a model swap.  The GPU and the page are stubbed as in
// renderer/brep-renderer-poses.test.ts; the scene graph, poses, batches and ray casts are the real code.

import * as THREE from 'three';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { inspectionMeasureOperand, type InspectionHit } from '../lib/inspection-contracts';
import { emptyMeasurementSelection, measurementCandidates } from '../lib/measure-selection';
import type { PreviewData, PreviewPart, PreviewTransform } from '../lib/preview';
import { localCadPointToAssembled, localCadPointToWorld } from './explode-pose';
import { displayMatrix, type Vec3Mm } from './explode-pose';
import { entityTopologyToken } from './inspection-hit';
import { LineSegments2 } from './fat-lines';
import type { FrameContext } from './presented-frame';

const WIDTH = 800;
const HEIGHT = 600;

vi.mock('three/webgpu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('three/webgpu')>();
  class FakeRenderer {
    domElement = {
      style: {} as Record<string, string>, clientWidth: 800, clientHeight: 600,
      addEventListener() {}, removeEventListener() {}, remove() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    };
    backend = { isWebGPUBackend: true };
    init = () => new Promise<void>(() => {}); // never ready: nothing is drawn
    setClearColor() {}
    getClearColor(color: THREE.Color) { return color; }
    getClearAlpha() { return 1; }
    setPixelRatio() {}
    getPixelRatio() { return 1; }
    setSize() {}
    getSize(target: THREE.Vector2) { return target.set(800, 600); }
    getDrawingBufferSize(target: THREE.Vector2) { return target.set(800, 600); }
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
    // the trackball internals BRepRenderer.frame() settles when it frames the first scene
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

// -- the fixture ------------------------------------------------------------------------------------------------------
//
// One part (a triangle face in the local plane z = 10 mm, one edge across it and one vertex), drawn by three nodes:
// `a` and `b` are two instances of the definition `bracket`; `c` is another definition (`bracket-copy`) with the same
// geometry, so all three share one mesh and one batch.  The placement is a turned parent folded into the node (a
// preview flattens its parents): local x -> assembly y, local y -> assembly z, local z -> assembly x.  The local point
// (15, 20, 10) of `a` is at (12, 20, 30) mm in the assembly; exploding `a` by (0, 7, 11) mm shows it at (12, 27, 41) mm,
// i.e. (0.012, 0.027, 0.041) m in the Three world (docs/冲突评审/03-方案与验收.md, item 11).

const turned = (origin: Vec3Mm): PreviewTransform => ({
  origin: [...origin] as [number, number, number], x_axis: [0, 1, 0], y_axis: [0, 0, 1], z_axis: [1, 0, 0],
});
const PLACEMENT_A = turned([2, 5, 10]);
const PLACEMENT_B = turned([2, 5, 60]);
const PLACEMENT_C = turned([2, 60, 10]);
const OFFSET_A: Vec3Mm = [0, 7, 11];

const FACE_POINT: Vec3Mm = [15, 20, 10];
const EDGE_POINT: Vec3Mm = [22, 8, 10];
const VERTEX: Vec3Mm = [30, 30, 10];

/** CAD mm -> glTF metres, (x, y, z) -> (x, z, -y) / 1000. */
const gltf = (p: Vec3Mm) => [p[0] / 1000, p[2] / 1000, -p[1] / 1000];

function bracket(key: string, prefix: string): PreviewPart {
  return {
    key, definitionId: 'bracket',
    // counter-clockwise seen from local +z: the front face looks along assembly +x
    positions: new Float32Array([...gltf([0, 0, 10]), ...gltf([40, 0, 10]), ...gltf([0, 40, 10])]),
    normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]),
    indices: new Uint32Array([0, 1, 2]),
    edgePositions: new Float32Array([...gltf([4, 8, 10]), ...gltf([36, 8, 10])]),
    edgeIndices: new Uint32Array([0, 1]),
    vertexPositions: new Float32Array(gltf(VERTEX)),
    vertexIds: [`${prefix}vertex/v-7`],
    faceGroups: [{ entity_id: `${prefix}face/f-3`, first_index: 0, index_count: 3 }],
    edgeGroups: [{ entity_id: `${prefix}edge/e-5`, first_index: 0, index_count: 2 }],
    solidEntityId: `${prefix}solid/s-1`,
  };
}

function pairPreview(): PreviewData {
  return {
    parts: new Map([['k-bracket', bracket('k-bracket', 'entity/bracket/')]]),
    nodes: [
      { nodeId: 'node/pair/a', partKey: 'k-bracket', definitionId: 'bracket', displayName: 'a', transform: PLACEMENT_A, occurrenceKey: 'occ/pair/a', definitionBindingKey: 'def/bracket@k-bracket' },
      { nodeId: 'node/pair/b', partKey: 'k-bracket', definitionId: 'bracket', displayName: 'b', transform: PLACEMENT_B, occurrenceKey: 'occ/pair/b', definitionBindingKey: 'def/bracket@k-bracket' },
      { nodeId: 'node/pair/c', partKey: 'k-bracket', definitionId: 'bracket-copy', displayName: 'c', transform: PLACEMENT_C, occurrenceKey: 'occ/pair/c', definitionBindingKey: 'def/bracket-copy@k-bracket' },
    ],
    missing: [],
  };
}

const BINDING: FrameContext = {
  binding: {
    session: { serverInstanceId: 'srv', workspaceId: 'ws', notebookKey: 'pair.py', activationEpoch: 1, kernelEpoch: 1, modelPublishId: 4 },
    bindingId: 'binding-4', bindingStatus: 'ready',
  },
  explode: null,
};

function setUp(preview: PreviewData = pairPreview()): View {
  const host = { clientWidth: WIDTH, clientHeight: HEIGHT, append() {}, appendChild() {}, addEventListener() {}, removeEventListener() {} } as unknown as HTMLElement;
  const view = new SceneView(host, { interactive: false, ssao: false });
  view.engine.setFrameContext(() => BINDING);
  view.loadPreview(preview);
  // look along assembly -x at the three instances (the Three world has CAD axes, in metres)
  const camera = view.engine.camera as THREE.PerspectiveCamera;
  camera.aspect = WIDTH / HEIGHT;
  camera.near = 0.001;
  camera.far = 10;
  camera.up.set(0, 0, 1);
  camera.position.set(0.3, 0.05, 0.05);
  view.engine.controls.target.set(0.012, 0.05, 0.05);
  camera.lookAt(view.engine.controls.target);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  return view;
}

/** The pointer event that lands on a Three world point, nudged by (dx, dy) CSS px. */
function clickAt(view: View, world: THREE.Vector3, dx = 0, dy = 0): PointerEvent {
  const ndc = world.clone().project(view.engine.camera);
  return { clientX: (ndc.x + 1) / 2 * WIDTH + dx, clientY: (1 - ndc.y) / 2 * HEIGHT + dy, ctrlKey: false, metaKey: false } as PointerEvent;
}

/** Where node *nodeId* draws its local point now (Three world metres). */
function drawn(view: View, nodeId: string, local: Vec3Mm): THREE.Vector3 {
  return localCadPointToWorld(view.inspectionPose(nodeId)!.pose, local);
}

function explodeA(view: View): void {
  const assembled = view.engine.getNodeAssembledMatrix('node/pair/a')!;
  view.engine.setNodeDisplayMatrices(new Map([['node/pair/a', displayMatrix(assembled, OFFSET_A)]]));
}

const close = (actual: readonly number[], expected: readonly number[], digits = 6) =>
  actual.forEach((value, index) => expect(value).toBeCloseTo(expected[index], digits));

/** The first candidate the measurement tool would show (auto filter). */
function firstCandidate(view: View, event: PointerEvent) {
  return measurementCandidates(view.pickMeasurementCandidates(event), emptyMeasurementSelection())[0];
}

// -- tests ------------------------------------------------------------------------------------------------------------

describe('shared hits on instances that share one mesh (E-04 P0 1)', () => {
  it('names the instance, its definition and the entity token of the part actually clicked', () => {
    const view = setUp();
    view.setSelectionMode('face');
    const results = ['node/pair/a', 'node/pair/b', 'node/pair/c'].map((nodeId) => view.pick(clickAt(view, drawn(view, nodeId, FACE_POINT)))!);

    expect(results.map((r) => [r.nodeId, r.hit?.nodeId, r.hit?.occurrenceKey, r.hit?.definitionBindingKey])).toEqual([
      ['node/pair/a', 'node/pair/a', 'occ/pair/a', 'def/bracket@k-bracket'],
      ['node/pair/b', 'node/pair/b', 'occ/pair/b', 'def/bracket@k-bracket'],
      ['node/pair/c', 'node/pair/c', 'occ/pair/c', 'def/bracket-copy@k-bracket'],
    ]);
    // one mesh, one entity id (the first definition's prefix); the token is what each definition is asked with
    for (const result of results) {
      expect(result.entityId).toBe('entity/bracket/face/f-3');
      expect(result.hit).toMatchObject({ kind: 'face', topologyToken: 'f-3', entityId: 'entity/bracket/face/f-3', bindingId: 'binding-4' });
      close(result.hit!.localCadPointMm, FACE_POINT);
    }
    expect(inspectionMeasureOperand(results[2].hit!)).toEqual({
      occurrence_key: 'occ/pair/c', definition_binding_key: 'def/bracket-copy@k-bracket', kind: 'face', topology_token: 'f-3',
    });
    // the instances are batched (one draw for the shared mesh), and picks still answer per instance
    expect(view.engine.modelRoot.children.some((child) => child instanceof THREE.InstancedMesh)).toBe(true);
    // same local point, three different assembly readings
    close(results[0].hit!.assembledCadPointMm, [12, 20, 30]);
    close(results[1].hit!.assembledCadPointMm, [12, 20, 80]);
    close(results[2].hit!.assembledCadPointMm, [12, 75, 30]);
  });

  it('hands the active tool exactly one hit per click, and blank clicks to nobody else', () => {
    const view = setUp();
    const receiver = vi.fn<(hit: InspectionHit) => void>();
    view.onPick = vi.fn();
    view.onClear = vi.fn();
    view.setInspectionTool(view.inspectionHitReceiver(receiver));
    const pick = vi.spyOn(view, 'pick');

    view['dispatchViewportClick'](clickAt(view, drawn(view, 'node/pair/b', FACE_POINT)));
    expect(receiver).toHaveBeenCalledOnce();
    expect(receiver.mock.calls[0][0]).toMatchObject({ nodeId: 'node/pair/b', occurrenceKey: 'occ/pair/b', kind: 'face' });

    view['dispatchViewportClick'](clickAt(view, new THREE.Vector3(0.012, -0.2, -0.2))); // nothing there
    expect(receiver).toHaveBeenCalledOnce();
    expect(pick).not.toHaveBeenCalled();
    expect(view.onPick).not.toHaveBeenCalled();
    expect(view.onClear).not.toHaveBeenCalled();

    // the tool leaves: ordinary selection gets the next click, with the same instance hit attached
    view.setInspectionTool(null);
    view.setSelectionMode('face');
    view['dispatchViewportClick'](clickAt(view, drawn(view, 'node/pair/b', FACE_POINT)));
    expect(receiver).toHaveBeenCalledOnce();
    expect(view.onPick).toHaveBeenCalledOnce();
    expect(vi.mocked(view.onPick!).mock.calls[0][0].hit).toMatchObject({ occurrenceKey: 'occ/pair/b' });
  });
});

describe('display, part-local and assembled coordinates (E-04 P0 2)', () => {
  it('moves the displayed point with the explode pose and keeps the local and assembled readings', () => {
    const view = setUp();
    view.setSelectionMode('face');
    const before = view.pick(clickAt(view, drawn(view, 'node/pair/a', FACE_POINT)))!.hit!;
    close(before.worldPointM, [0.012, 0.020, 0.030]);

    explodeA(view);
    const shown = drawn(view, 'node/pair/a', FACE_POINT);
    close(shown.toArray(), [0.012, 0.027, 0.041]); // the design's (12,20,30) + (0,7,11) mm
    const moved = view.pick(clickAt(view, shown))!.hit!;
    expect(moved.occurrenceKey).toBe('occ/pair/a');
    expect(moved.poseRevision).toBeGreaterThan(before.poseRevision);
    close(moved.worldPointM.map((m) => m * 1000), [12, 27, 41], 4); // display: Three world x 1000 (root axes are CAD's)
    close(moved.localCadPointMm, FACE_POINT, 4);
    close(moved.assembledCadPointMm, [12, 20, 30], 4);
    // the assembled point is A l, whatever the display
    const pose = view.inspectionPose('node/pair/a')!;
    close(localCadPointToAssembled(pose.pose, moved.localCadPointMm).toArray(), moved.assembledCadPointMm);
    close(pose.pose.offsetMm, OFFSET_A);
    // the untouched instance keeps its pose
    expect(view.inspectionPose('node/pair/b')!.pose.offsetMm).toEqual([0, 0, 0]);

    view.engine.resetNodeDisplayMatrices();
    const back = view.pick(clickAt(view, drawn(view, 'node/pair/a', FACE_POINT)))!.hit!;
    close(back.worldPointM, before.worldPointM, 9);
    close(back.localCadPointMm, before.localCadPointMm, 4);
    close(back.assembledCadPointMm, before.assembledCadPointMm, 4);
    expect(view.inspectionPose('node/pair/a')!.pose.display.elements).toEqual(view.engine.getNodeAssembledMatrix('node/pair/a')!.elements);
  });
});

describe('candidates against the returned hit (E-04 P0 3)', () => {
  it('returns the vertex itself, the edge point and the face point, the same from the candidate list and from pick', () => {
    const view = setUp();
    view.setInspectionTool(() => {}); // vertex clouds show while a tool is active
    explodeA(view);
    const cases: [kind: 'vertex' | 'edge' | 'face', local: Vec3Mm, nudge: number, token: string][] = [
      ['vertex', VERTEX, 3, 'v-7'],
      ['edge', EDGE_POINT, 0, 'e-5'],
      ['face', FACE_POINT, 0, 'f-3'],
    ];
    for (const [kind, local, nudge, token] of cases) {
      const event = clickAt(view, drawn(view, 'node/pair/a', local), nudge, nudge);
      const candidate = firstCandidate(view, event);
      expect(candidate.kind).toBe(kind);
      expect(candidate.hit).toMatchObject({ nodeId: 'node/pair/a', kind, topologyToken: token, entityId: candidate.entityId });
      close(candidate.hit!.localCadPointMm, local, 4);
      close(candidate.hit!.worldPointM, candidate.pointWorld, 12);
      // the shared hit a tool gets is that same candidate's
      expect(view.pickInspectionHit(event)).toEqual(candidate.hit);

      view.setSelectionMode(kind);
      const picked = view.pick(event)!;
      expect(picked.entityId).toBe(candidate.entityId);
      expect(picked.hit).toMatchObject({ occurrenceKey: 'occ/pair/a', kind, topologyToken: token });
      close(picked.hit!.localCadPointMm, candidate.hit!.localCadPointMm, 4);
    }
    // a nudged vertex click reads the vertex, not the ray's nearest point
    const vertex = firstCandidate(view, clickAt(view, drawn(view, 'node/pair/a', VERTEX), 3, 3)).hit!;
    close(vertex.localCadPointMm, VERTEX, 5);
    close(vertex.assembledCadPointMm, [12, 35, 40], 5);
  });

  it('marks every older hit stale after a model swap and never answers with the old instance', () => {
    const view = setUp();
    view.setSelectionMode('face');
    const old = view.pick(clickAt(view, drawn(view, 'node/pair/a', FACE_POINT)))!.hit!;
    expect(view.isHitCurrent(old)).toBe(true);
    explodeA(view); // a pose change keeps the hit (its local point still holds)
    expect(view.isHitCurrent(old)).toBe(true);

    // the model is published again with `a` gone and `b` renamed
    const next = pairPreview();
    next.nodes = [{ ...next.nodes[1], occurrenceKey: 'occ/pair/b2' }];
    view.loadPreview(next);
    expect(view.isHitCurrent(old)).toBe(false);
    const where = drawn(view, 'node/pair/b', FACE_POINT);
    const fresh = view.pick(clickAt(view, where))!.hit!;
    expect(fresh).toMatchObject({ nodeId: 'node/pair/b', occurrenceKey: 'occ/pair/b2' });
    expect(fresh.sceneGeneration).not.toBe(old.sceneGeneration);
    expect(view.pick(clickAt(view, new THREE.Vector3(0.012, 0.020, 0.030)))).toBeNull(); // where `a` was

    // an unbound scene (no occurrence keys) still selects, without a shared hit
    const unbound = pairPreview();
    unbound.nodes = unbound.nodes.map(({ occurrenceKey: _o, definitionBindingKey: _d, ...node }) => node);
    view.loadPreview(unbound);
    const plain = view.pick(clickAt(view, drawn(view, 'node/pair/b', FACE_POINT)))!;
    expect(plain.entityId).toBe('entity/bracket/face/f-3');
    expect(plain.hit).toBeUndefined();
    view.setInspectionTool(() => {});
    expect(firstCandidate(view, clickAt(view, drawn(view, 'node/pair/b', FACE_POINT))).hit).toBeUndefined();
    expect(view.pickInspectionHit(clickAt(view, drawn(view, 'node/pair/b', FACE_POINT)))).toBeNull();

    view.clearScene();
    expect(view.isHitCurrent(fresh)).toBe(false);
  });

  it('answers with the first-ranked candidate only: an unbound part in front is not skipped for a bound one', () => {
    const view = setUp();
    view.setSelectionMode('face');
    const bound = view.pick(clickAt(view, drawn(view, 'node/pair/a', FACE_POINT)))!.hit!;
    const candidate = { nodeId: 'node/pair/a', entityId: 'entity/bracket/face/f-3', instanceLabel: 'a', kind: 'face' as const, pointWorld: [0, 0, 0] as [number, number, number], screenDistance: 0, depth: 1 };
    vi.spyOn(view, 'pickMeasurementCandidates').mockReturnValue([
      { ...candidate, nodeId: 'node/loose', entityId: 'entity/loose/face/f-1' }, // the nearest face, of a part no binding resolves
      { ...candidate, screenDistance: 2, hit: bound },
    ]);
    expect(view.pickInspectionHit({} as PointerEvent)).toBeNull();
  });

  it('finds the node of a saved instance, and refuses a key two nodes claim', () => {
    const view = setUp();
    expect(view.nodeIdForOccurrence('occ/pair/b')).toBe('node/pair/b');
    expect(view.nodeIdForOccurrence('occ/pair/z')).toBeNull();
    const twice = pairPreview();
    twice.nodes[1] = { ...twice.nodes[1], occurrenceKey: 'occ/pair/a' };
    view.loadPreview(twice);
    expect(view.nodeIdForOccurrence('occ/pair/a')).toBeNull();
    expect(view.nodeIdForOccurrence('occ/pair/c')).toBe('node/pair/c');
  });

  it('reports no binding when the page vouches for none', () => {
    const view = setUp();
    view.engine.setFrameContext(() => ({ binding: null, explode: null }));
    view.setSelectionMode('face');
    expect(view.pick(clickAt(view, drawn(view, 'node/pair/a', FACE_POINT)))!.hit!.bindingId).toBeNull();
  });
});

describe('entity topology tokens', () => {
  it('reads the token after the kind segment and refuses another kind', () => {
    expect(entityTopologyToken('entity/bracket/face/f-3', 'face')).toBe('f-3');
    expect(entityTopologyToken('entity/nb/body:base/edge/e-5', 'edge')).toBe('e-5');
    expect(entityTopologyToken('entity/bracket/edge/e-5', 'face')).toBeNull();
    expect(entityTopologyToken('entity/bracket/face/', 'face')).toBeNull();
    expect(entityTopologyToken('face/f-3', 'face')).toBeNull();
    // the definition is a part name: one called like a kind is still the definition
    expect(entityTopologyToken('entity/face/edge/e-5', 'edge')).toBe('e-5');
    expect(entityTopologyToken('entity/face/face/f-3', 'face')).toBe('f-3');
    expect(entityTopologyToken('entity/edge/body:vertex/vertex/v-1', 'vertex')).toBe('v-1');
    expect(entityTopologyToken('entity/face/edge/e-5', 'face')).toBeNull();
    expect(entityTopologyToken('bracket/face/f-3', 'face')).toBeNull();
    // an open body whose name holds a `/` (compile_open_bodies: body/nb/a%2Fb): the token is still the last segment
    expect(entityTopologyToken('entity/nb/body:a/b/vertex/vertex_0', 'vertex')).toBe('vertex_0');
    expect(entityTopologyToken('entity/nb/body:a/face/edge/e-2', 'edge')).toBe('e-2');
  });
});

describe('names the notebook chose that read like kinds or surfaces', () => {
  /** The pair, its definition called *name*: entity ids `entity/<name>/<kind>/<token>`. */
  function named(name: string): PreviewData {
    const data = pairPreview();
    data.parts = new Map([['k-bracket', bracket('k-bracket', `entity/${name}/`)]]);
    return data;
  }

  it('highlights a vertex, an edge and a face as themselves whatever the definition is called', () => {
    for (const name of ['face', 'edge', 'vertex', 'solid']) {
      const view = setUp(named(name));
      view.setSelectionMode('vertex'); // the vertex clouds show
      const overlay = (entityId: string) => view.buildEntityOverlays('node/pair/a', entityId, '#ff0000');
      const [vertex, edge, face] = [`entity/${name}/vertex/v-7`, `entity/${name}/edge/e-5`, `entity/${name}/face/f-3`].map(overlay);
      expect([vertex.length, edge.length, face.length], name).toEqual([1, 1, 1]);
      expect(vertex[0], name).toBeInstanceOf(THREE.Sprite); // one dot, not the whole part
      expect(edge[0], name).toBeInstanceOf(LineSegments2);
      expect(face[0], name).toBeInstanceOf(THREE.Mesh);
      expect((face[0] as THREE.Mesh).geometry.drawRange, name).toMatchObject({ start: 0, count: 3 });
    }
  });

  it('tells an assembly named `surface` from a surface value by the instance key', () => {
    const data = pairPreview();
    // the assembly `surface`: node ids node/surface/<component>, instance keys occ/surface/<component>
    data.nodes = data.nodes.map((node) => ({
      ...node, nodeId: node.nodeId.replace('node/pair/', 'node/surface/'), occurrenceKey: node.occurrenceKey!.replace('occ/pair/', 'occ/surface/'),
    }));
    // and a real surface value of the notebook, `sheet`
    data.nodes.push({ ...data.nodes[2], nodeId: 'node/surface/sheet', displayName: 'sheet', transform: turned([2, 110, 10]), occurrenceKey: 'surface/sheet', definitionBindingKey: 'surface/sheet@k-bracket' });
    const view = setUp(data);
    view.setInspectionTool(() => {});
    const at = (nodeId: string) => clickAt(view, drawn(view, nodeId, FACE_POINT));

    const part = firstCandidate(view, at('node/surface/a'));
    expect(part?.hit).toMatchObject({ nodeId: 'node/surface/a', occurrenceKey: 'occ/surface/a', kind: 'face' });
    expect(view.surfaceAt(at('node/surface/a'))).toBeNull();
    expect(firstCandidate(view, at('node/surface/sheet'))).toBeUndefined(); // a surface is not measured
    expect(view.surfaceAt(at('node/surface/sheet'))).toBe('sheet');

    // a preview without instance keys keeps the node-id rule
    const unkeyed = pairPreview();
    unkeyed.nodes = [{ nodeId: 'node/surface/sheet', partKey: 'k-bracket', definitionId: 'sheet', displayName: 'sheet', transform: PLACEMENT_A }];
    view.loadPreview(unkeyed);
    expect(firstCandidate(view, at('node/surface/sheet'))).toBeUndefined();
    expect(view.surfaceAt(at('node/surface/sheet'))).toBe('sheet');
  });
});

