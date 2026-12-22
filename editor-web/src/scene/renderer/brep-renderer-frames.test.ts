// E-05 acceptance on the real BRepRenderer: the explode player stepping a fixed two-plus-one-part assembly (next,
// previous, reset, quick reversals, no drift), and the presented frame each on-screen render publishes (identity,
// poses, camera, CSS viewport).  The GPU and the page are stubbed as in brep-renderer-poses.test.ts; the scene graph,
// the display matrices, the batches and the render loop are the renderer's own code.

import * as THREE from 'three';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { parseResolvedPlan, type ExplodeMotion, type ResolvedExplodePlan } from '../../lib/explode-steps';
import type { PreviewData, PreviewPart, PreviewTransform } from '../../lib/preview';
import { CAD_TO_GLTF } from '../cad-three';
import { displayMatrix, type Vec3Mm } from '../explode-pose';
import { ExplodePlayer } from '../explode-player';
import { SceneLayerHost, type LayerViewLike } from '../layers/layer-host';
import { frameIdentity, frameLocalCadToClientCss, frameLocalCadToWorld, frameWorldToClientCss, sameFrame, type FrameContext, type PresentedFrame } from '../presented-frame';

vi.mock('three/webgpu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('three/webgpu')>();
  class FakeRenderer {
    domElement = {
      style: {} as Record<string, string>, clientWidth: 0, clientHeight: 0,
      addEventListener() {}, removeEventListener() {}, remove() {},
      getBoundingClientRect: () => ({ left: 120, top: 80, width: 800, height: 600 }),
    };
    backend = { isWebGPUBackend: true };
    init = () => new Promise<void>(() => {}); // never ready: the test drives frames itself
    setClearColor() {}
    getClearColor(color: THREE.Color) { return color; }
    getClearAlpha() { return 1; }
    setPixelRatio() {}
    getPixelRatio() { return 2; }
    setSize() {}
    getSize(target: THREE.Vector2) { return target.set(800, 600); }
    getDrawingBufferSize(target: THREE.Vector2) { return target.set(1600, 1200); }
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
  vi.stubGlobal('window', { devicePixelRatio: 2, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, getContext: () => context }) });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});
afterAll(() => { vi.unstubAllGlobals(); });

// -- the fixed assembly ------------------------------------------------------------------------------

const identity: PreviewTransform = { origin: [0, 0, 0], x_axis: [1, 0, 0], y_axis: [0, 1, 0], z_axis: [0, 0, 1] };
/** Turned +90 degrees about CAD Z and moved to (30, 0, 0) mm: a rotated part, so a root-axis offset must not turn. */
const turned: PreviewTransform = { origin: [30, 0, 0], x_axis: [0, 1, 0], y_axis: [-1, 0, 0], z_axis: [0, 0, 1] };

function part(key: string): PreviewPart {
  const s = 0.01;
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

/** bolt-a and bolt-b share a part (a batch); bolt-b is turned; the plate has its own part. */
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

const REVISION = `sha256:${'ab'.repeat(32)}`;
/** Step 1 lifts the plate 45 mm; step 2 also moves the turned bolt-b 12.5 mm along root X. */
const OFFSETS: readonly (readonly Vec3Mm[])[] = [
  [[0, 0, 0], [0, 0, 0]],
  [[0, 0, 0], [0, 0, 45]],
  [[12.5, 0, 0], [0, 0, 45]],
];

function plan(leaves: string[][] = [['bolt-b'], ['plate']]): ResolvedExplodePlan {
  const checked = parseResolvedPlan({
    format: 'simplecadapi.explode.resolved', version: 1, assemblyId: 'pair', planRevision: REVISION, leaves,
    steps: [
      { id: 'lift-plate', label: 'lift the plate', description: 'the plate leaves the bolts', offsetsMm: OFFSETS[1] },
      { id: 'move-bolt', label: 'move bolt b', offsetsMm: OFFSETS[2] },
    ],
  });
  if (!checked.ok) throw new Error(checked.error);
  return checked.value;
}

const SMOOTH: ExplodeMotion = { durationMs: 400, reducedMotion: false };

type Rig = {
  renderer: Renderer;
  pipeline: { frames: number; render(): void; dispose(): void };
  player: ExplodePlayer;
  clock: { now: number };
  frames: PresentedFrame[];
  draw(): number;
};

function setUp(options: { motion?: ExplodeMotion; context?: () => FrameContext } = {}): Rig {
  const host = { clientWidth: 0, clientHeight: 0, append() {}, addEventListener() {} } as unknown as HTMLElement;
  const renderer = new BRepRenderer(host, { ssao: false });
  const pipeline = { frames: 0, render() { this.frames++; }, dispose() {} };
  (renderer as unknown as { pipeline: unknown }).pipeline = pipeline;
  renderer.loadPreview(preview());
  const clock = { now: 0 };
  const player = new ExplodePlayer(renderer, { now: () => clock.now, motion: () => options.motion ?? SMOOTH });
  renderer.setFrameContext(options.context ?? (() => ({ binding: null, explode: player.frameExplode() })));
  const frames: PresentedFrame[] = [];
  renderer.onFramePresented((frame) => frames.push(frame));
  const draw = () => {
    (renderer as unknown as { render(): void }).render();
    return pipeline.frames;
  };
  return { renderer, pipeline, player, clock, frames, draw };
}

const NODES = ['node/pair/bolt-b', 'node/pair/plate'];
const assembledOf = (renderer: Renderer, nodeId: string) => renderer.getNodeAssembledMatrix(nodeId)!;
/** The exact display matrices of a step, as the plan defines them. */
const stepMatrices = (renderer: Renderer, step: number) =>
  NODES.map((nodeId, i) => displayMatrix(assembledOf(renderer, nodeId), OFFSETS[step][i]));
const bitsOf = (m: THREE.Matrix4) => [...m.elements].map((v) => Object.is(v, -0) ? '-0' : String(v));
function expectAtStep(renderer: Renderer, step: number): void {
  stepMatrices(renderer, step).forEach((expected, i) => {
    expect(bitsOf(renderer.getNodeDisplayMatrix(NODES[i])!), `${NODES[i]} at step ${step}`).toEqual(bitsOf(expected));
  });
  // the unplanned bolt never moves
  expect(bitsOf(renderer.getNodeDisplayMatrix('node/pair/bolt-a')!)).toEqual(bitsOf(assembledOf(renderer, 'node/pair/bolt-a')));
}
const listenersOf = (renderer: Renderer) => (renderer as unknown as { beforeRenderListeners: Set<unknown> }).beforeRenderListeners.size;
const unbatched = (renderer: Renderer) => (renderer as unknown as { unbatchReasons: Map<string, ReadonlySet<string>> }).unbatchReasons.get('explode');

/** Run frames until the player rests (or `limitMs` passes), 16 ms apart. */
function settle(rig: Rig, limitMs = 2000): void {
  const end = rig.clock.now + limitMs;
  do {
    rig.clock.now += 16;
    rig.draw();
  } while (listenersOf(rig.renderer) > 0 && rig.clock.now < end);
}

// -- the explode player ------------------------------------------------------------------------------

describe('ExplodePlayer on the renderer', () => {
  it('binds the plan to the nodes on screen and draws them on their own from step 0', () => {
    const { renderer, player } = setUp();
    player.setSource({ plan: plan(), modelKey: 'model-1' });
    expect(player.state).toMatchObject({ status: 'ready', target: 0, stepCount: 2, phase: 'assembled', label: null });
    expect([...unbatched(renderer)!].sort()).toEqual(NODES);
    expectAtStep(renderer, 0);
  });

  it('steps next, previous and reset to the exact matrices of each step, rotated part included', () => {
    const rig = setUp();
    const { renderer, player } = rig;
    player.setSource({ plan: plan(), modelKey: 'model-1' });
    player.request('next');
    expect(player.state).toMatchObject({ target: 1, phase: 'transition', label: 'lift the plate', description: 'the plate leaves the bolts' });
    settle(rig);
    expectAtStep(renderer, 1);
    expect(player.state).toMatchObject({ target: 1, phase: 'exploded' });
    // the turned bolt moves along root X (CAD), i.e. glTF +x, not along its own turned axis
    player.request('next');
    settle(rig);
    expectAtStep(renderer, 2);
    const moved = renderer.getNodeDisplayMatrix('node/pair/bolt-b')!;
    const assembled = assembledOf(renderer, 'node/pair/bolt-b');
    expect(moved.elements[12] - assembled.elements[12]).toBeCloseTo(0.0125, 12);
    expect(moved.elements[13] - assembled.elements[13]).toBe(0);
    player.request('next'); // already at the last step
    expect(listenersOf(renderer)).toBe(0);
    player.request('previous');
    settle(rig);
    expectAtStep(renderer, 1);
    player.request('reset');
    settle(rig);
    expectAtStep(renderer, 0);
    expect(renderer['poses'].displaced.size).toBe(0);
    expect(player.state).toMatchObject({ target: 0, phase: 'assembled' });
  });

  it('turns a quick reversal where the parts are and still ends exactly on the step', () => {
    const rig = setUp();
    const { renderer, player, clock } = rig;
    player.setSource({ plan: plan(), modelKey: 'model-1' });
    player.request('next');
    clock.now += 100;
    rig.draw();
    const halfway = renderer.getNodeDisplayMatrix('node/pair/plate')!.elements[13]; // glTF y = CAD z
    expect(halfway).toBeGreaterThan(0);
    expect(halfway).toBeLessThan(0.045);
    player.request('previous'); // back while moving: from where the plate is now
    clock.now += 16;
    rig.draw();
    const turning = renderer.getNodeDisplayMatrix('node/pair/plate')!.elements[13];
    expect(turning).toBeGreaterThan(0);
    expect(turning).toBeLessThanOrEqual(halfway);
    settle(rig);
    expectAtStep(renderer, 0);
    // two quick nexts add up to step 2
    player.request('next');
    player.request('next');
    expect(player.state).toMatchObject({ target: 2 });
    settle(rig);
    expectAtStep(renderer, 2);
  });

  it('shows no drift after many random clicks at random moments', () => {
    const rig = setUp();
    const { renderer, player, clock } = rig;
    player.setSource({ plan: plan(), modelKey: 'model-1' });
    let seed = 7;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const actions = ['next', 'previous', 'reset', 'next'] as const;
    for (let i = 0; i < 300; i++) {
      player.request(actions[Math.floor(random() * actions.length)]);
      clock.now += Math.floor(random() * 120);
      rig.draw();
    }
    player.request('reset');
    settle(rig);
    expectAtStep(renderer, 0);
    player.request({ goto: 2 });
    settle(rig);
    expectAtStep(renderer, 2);
    player.request({ goto: 1 });
    settle(rig);
    expectAtStep(renderer, 1);
  });

  it('jumps without animation when motion is reduced', () => {
    const rig = setUp({ motion: { durationMs: 400, reducedMotion: true } });
    rig.player.setSource({ plan: plan(), modelKey: 'model-1' });
    rig.player.request('next');
    expect(listenersOf(rig.renderer)).toBe(0);
    expectAtStep(rig.renderer, 1);
    expect(rig.player.state).toMatchObject({ target: 1, phase: 'exploded' });
  });

  it('keeps the step for the same plan and model, and starts over for another plan, model or scene', () => {
    const rig = setUp({ motion: { durationMs: 0, reducedMotion: true } });
    const { renderer, player } = rig;
    player.setSource({ plan: plan(), modelKey: 'model-1' });
    player.request('next');
    player.setSource({ plan: plan(), modelKey: 'model-1' }); // a state frame that changed nothing of the plan
    expect(player.state).toMatchObject({ target: 1 });
    expectAtStep(renderer, 1);
    player.setSource({ plan: plan(), modelKey: 'model-2' }); // a new publish of the model
    expect(player.state).toMatchObject({ target: 0 });
    expectAtStep(renderer, 0);
    player.request('next');
    player.setSource(null); // partial, failed, waiting: back to the assembly
    expect(player.state).toEqual({ status: 'none' });
    expectAtStep(renderer, 0);
    expect(unbatched(renderer)).toBeUndefined();

    player.setSource({ plan: plan(), modelKey: 'model-2' });
    player.request('next');
    renderer.loadPreview(preview()); // the scene was replaced (all assembled): the old binding writes nothing more
    player.request('next');
    expect(player.state).toEqual({ status: 'none' });
    expectAtStep(renderer, 0);
    player.setSource({ plan: plan(), modelKey: 'model-2' }); // the page binds the plan to the new scene
    expect(player.state).toMatchObject({ status: 'ready', target: 0 });
  });

  it('stops a running transition whose scene was replaced', () => {
    const rig = setUp();
    rig.player.setSource({ plan: plan(), modelKey: 'model-1' });
    rig.player.request('next');
    rig.renderer.loadPreview(preview());
    settle(rig);
    expect(listenersOf(rig.renderer)).toBe(0);
    expectAtStep(rig.renderer, 0);
  });

  it('puts the parts back at once when another tool takes over during a transition back to the assembly', () => {
    const rig = setUp();
    const { renderer, player, clock } = rig;
    player.setSource({ plan: plan(), modelKey: 'model-1' });
    player.request({ goto: 2 });
    settle(rig);
    player.request('reset');
    clock.now += 100;
    rig.draw(); // halfway back
    expect(renderer['poses'].displaced.size).toBeGreaterThan(0);
    player.setBlocked(true);
    expectAtStep(renderer, 0);
    expect(listenersOf(renderer)).toBe(0);
    expect(player.frameExplode()).toEqual({ planRevision: REVISION, step: 0, stepCount: 2, settled: true });
  });

  it('reports a plan whose parts are not on screen, and moves nothing', () => {
    const { renderer, player } = setUp();
    player.setSource({ plan: plan([['bolt-b'], ['cover']]), modelKey: 'model-1' });
    expect(player.state).toEqual({ status: 'unbound', planRevision: REVISION, error: 'no drawn part has path cover' });
    player.request('next');
    expectAtStep(renderer, 0);
    expect(unbatched(renderer)).toBeUndefined();
  });

  it('puts the parts back while another tool is in use and refuses steps until it is done', () => {
    const rig = setUp();
    const { renderer, player } = rig;
    player.setSource({ plan: plan(), modelKey: 'model-1' });
    player.request({ goto: 2 });
    settle(rig);
    player.setBlocked(true);
    expectAtStep(renderer, 0);
    expect(player.state).toMatchObject({ target: 0, blocked: true });
    player.request('next');
    expect(player.state).toMatchObject({ target: 0 });
    player.setBlocked(false);
    player.request('next');
    settle(rig);
    expectAtStep(renderer, 1);
  });
});

// -- presented frames --------------------------------------------------------------------------------

describe('presented frames', () => {
  it('numbers each on-screen render, and only those, after the render was submitted', () => {
    const rig = setUp();
    const { renderer, pipeline, frames } = rig;
    expect(renderer.presentedFrame).toBeNull();
    const seen: number[] = [];
    renderer.onFramePresented(() => seen.push(pipeline.frames));
    rig.draw();
    expect(frames.map((f) => f.frameId)).toEqual([1]);
    expect(seen).toEqual([1]); // the pipeline had drawn when the frame was published
    rig.draw(); // idle: nothing to draw, no frame
    expect(frames).toHaveLength(1);
    renderer.invalidate();
    rig.draw();
    renderer.requestFrame();
    rig.draw();
    expect(frames.map((f) => f.frameId)).toEqual([1, 2, 3]);
    expect(renderer.presentedFrame).toBe(frames[2]);
    // an offscreen render (snapshotPng) is not a presented frame
    (renderer as unknown as { render(target: unknown): void }).render(new THREE.RenderTarget(1, 1));
    expect(frames).toHaveLength(3);
  });

  it('publishes nothing for a render that failed', () => {
    const rig = setUp();
    rig.draw();
    rig.pipeline.render = () => { throw new Error('device lost'); };
    rig.renderer.invalidate();
    expect(() => rig.draw()).toThrow('device lost');
    expect(rig.frames.map((f) => f.frameId)).toEqual([1]);
    expect(rig.renderer.presentedFrame?.frameId).toBe(1);
  });

  it('gives every renderer (canvas) its own viewport generation', () => {
    const a = setUp();
    const b = setUp();
    a.draw();
    b.draw();
    expect(a.frames[0].frameId).toBe(1);
    expect(b.frames[0].frameId).toBe(1);
    expect(a.frames[0].viewportGeneration).not.toBe(b.frames[0].viewportGeneration);
    expect(sameFrame(frameIdentity(a.frames[0]), frameIdentity(b.frames[0]))).toBe(false);
    expect(sameFrame(frameIdentity(a.frames[0]), frameIdentity(a.frames[0]))).toBe(true);
  });

  it('carries the binding and explode step of the page as they were when the frame was prepared', () => {
    let calls = 0;
    const binding = {
      session: { serverInstanceId: 'server-a', workspaceId: 'w', notebookKey: 'pair.py', activationEpoch: 1, kernelEpoch: 1, modelPublishId: 1 },
      bindingId: 'server-a:1.1.1',
      bindingStatus: 'pending' as const,
    };
    let player: ExplodePlayer | null = null;
    const rig = setUp({ motion: { durationMs: 0, reducedMotion: true }, context: () => { calls++; return { binding, explode: player!.frameExplode() }; } });
    player = rig.player;
    rig.draw();
    expect(calls).toBe(1);
    expect(rig.frames[0].binding).toEqual(binding);
    expect(rig.frames[0].explode).toBeNull();
    rig.player.setSource({ plan: plan(), modelKey: 'm' });
    rig.player.request('next');
    rig.draw();
    expect(rig.frames[1].explode).toEqual({ planRevision: REVISION, step: 1, stepCount: 2, settled: true });
    expect(frameIdentity(rig.frames[1])).toMatchObject({ bindingId: 'server-a:1.1.1', serverInstanceId: 'server-a' });
  });

  it('holds the poses it drew: each moving frame, its pose revision, and frozen copies later changes do not reach', () => {
    const rig = setUp();
    const { renderer, player, clock, frames } = rig;
    player.setSource({ plan: plan(), modelKey: 'model-1' });
    rig.draw();
    const rest = frames.at(-1)!;
    player.request('next');
    for (let i = 0; i < 4; i++) {
      clock.now += 50;
      rig.draw();
      const frame = frames.at(-1)!;
      expect(frame.poseRevision).toBe(renderer.poseRevision);
      expect(frame.explode).toMatchObject({ step: 1, settled: false });
      for (const nodeId of [...NODES, 'node/pair/bolt-a']) {
        expect(frame.poses.get(nodeId)!.display).toEqual(renderer.getNodeDisplayMatrix(nodeId)!.elements);
        expect(frame.poses.get(nodeId)!.assembled).toEqual(assembledOf(renderer, nodeId).elements);
      }
    }
    settle(rig);
    const end = frames.at(-1)!;
    expect(end.explode).toMatchObject({ step: 1, settled: true });
    expect(end.poses.get('node/pair/plate')!.display).toEqual(stepMatrices(renderer, 1)[1].elements);
    // the frame at rest still holds the assembled pose; an unmoved node's entry is shared, not copied
    expect(rest.poses.get('node/pair/plate')!.display).toEqual(assembledOf(renderer, 'node/pair/plate').elements);
    expect(end.poses.get('node/pair/bolt-a')).toBe(rest.poses.get('node/pair/bolt-a'));
    expect(Object.isFrozen(end)).toBe(true);
    expect(Object.isFrozen(end.poses.get('node/pair/plate')!.display)).toBe(true);
    expect(() => (end.poses as Map<string, unknown>).set('x', null)).toThrow(TypeError);
    expect(() => (end.poses as Map<string, unknown>).delete('node/pair/plate')).toThrow(TypeError);
    // a scene replacement is a new scene generation, with every node assembled again
    renderer.loadPreview(preview());
    rig.draw();
    expect(frames.at(-1)!.sceneGeneration).toBeGreaterThan(end.sceneGeneration);
    expect(frames.at(-1)!.poses.get('node/pair/plate')!.display).toEqual(assembledOf(renderer, 'node/pair/plate').elements);
  });

  it('records the camera, projection and CSS viewport, enough to place a part-local point on the page', () => {
    const rig = setUp();
    const { renderer, player, frames } = rig;
    renderer.camera.position.set(0, -0.5, 0);
    renderer.camera.up.set(0, 0, 1);
    renderer.camera.lookAt(0, 0, 0);
    renderer.camera.aspect = 800 / 600;
    renderer.camera.updateProjectionMatrix();
    player.setSource({ plan: plan(), modelKey: 'model-1' });
    rig.draw();
    const frame = frames.at(-1)!;
    expect(frame.viewport).toEqual({ originCss: [120, 80], widthCss: 800, heightCss: 600, pixelRatio: 2, drawingBuffer: [1600, 1200] });
    expect(frame.camera).toMatchObject({ projection: 'perspective', position: [0, -0.5, 0], target: [0, 0, 0], up: [0, 0, 1], fovDeg: 42 });
    expect(frame.camera.projectionMatrix).toEqual(renderer.camera.projectionMatrix.elements);
    expect(frame.camera.viewMatrix).toEqual(renderer.camera.matrixWorldInverse.elements);
    expect(frame.root).toEqual(renderer.modelRoot.matrixWorld.elements);
    // the world origin is at the centre of the canvas: (120 + 400, 80 + 300)
    const centre = frameWorldToClientCss(frame, new THREE.Vector3(0, 0, 0))!;
    expect(centre[0]).toBeCloseTo(520, 9);
    expect(centre[1]).toBeCloseTo(380, 9);
    expect(frameWorldToClientCss(frame, new THREE.Vector3(0, -1, 0))).toBeNull(); // behind the camera
    // a part-local point through the frame's own matrices lands where Three projects the drawn point
    const check = (frameToCheck: PresentedFrame, nodeId: string, local: Vec3Mm) => {
      const object = renderer.nodeObject(nodeId)!;
      renderer.threeScene.updateMatrixWorld(); // what a real render does first (the stub pipeline does not)
      const world = new THREE.Vector3(local[0] / 1000, local[2] / 1000, -local[1] / 1000).applyMatrix4(object.matrixWorld);
      const h = frameLocalCadToWorld(frameToCheck, nodeId)!;
      const expectedH = object.matrixWorld.clone().multiply(CAD_TO_GLTF);
      h.elements.forEach((v, k) => expect(v).toBeCloseTo(expectedH.elements[k], 12));
      const ndc = world.clone().project(renderer.camera);
      const css = frameLocalCadToClientCss(frameToCheck, nodeId, local)!;
      expect(css[0]).toBeCloseTo(120 + (ndc.x + 1) / 2 * 800, 6);
      expect(css[1]).toBeCloseTo(80 + (1 - ndc.y) / 2 * 600, 6);
    };
    check(frame, 'node/pair/plate', [5, 5, 0]);
    player.request({ goto: 2 });
    settle(rig);
    check(frames.at(-1)!, 'node/pair/bolt-b', [5, 0, 1]);
    check(frames.at(-1)!, 'node/pair/plate', [5, 5, 0]);
    expect(frameLocalCadToClientCss(frames.at(-1)!, 'node/pair/none', [0, 0, 0])).toBeNull();
  });

  it('stops publishing once disposed', () => {
    const rig = setUp();
    rig.draw();
    rig.renderer.dispose();
    expect(rig.renderer.presentedFrame).toBeNull();
  });
});

describe('ExplodePlayer and its renderer', () => {
  it('binds the current plan again when attached to another renderer, and puts the parts of the old one back', () => {
    const a = setUp({ motion: { durationMs: 0, reducedMotion: true } });
    const b = setUp();
    const player = a.player;
    player.setSource({ plan: plan(), modelKey: 'model-1' });
    player.request('next');
    expectAtStep(a.renderer, 1);
    player.attach(b.renderer);
    expectAtStep(a.renderer, 0);
    expect(unbatched(a.renderer)).toBeUndefined();
    expect(player.state).toMatchObject({ status: 'ready', target: 0 });
    expect([...unbatched(b.renderer)!].sort()).toEqual(NODES);
    player.request('next');
    expectAtStep(b.renderer, 1);
    expectAtStep(a.renderer, 0);
    player.attach(null); // the page left (or StrictMode's trial unmount): parts back, ready to attach again
    expectAtStep(b.renderer, 0);
    expect(player.state).toEqual({ status: 'none' });
    player.attach(b.renderer);
    expect(player.state).toMatchObject({ status: 'ready', target: 0 });
  });
});

describe('scene layers on moving parts', () => {
  it('draws an anchored item at its part\'s pose in every presented frame of a transition', () => {
    const rig = setUp();
    const { renderer, player } = rig;
    const view: LayerViewLike = { engine: renderer, nodes: renderer.nodes, nodeObject: (id) => renderer.nodeObject(id) };
    // the layer comes first, as in SceneView (section contours), so its before-render hook runs before the player's
    const host = new SceneLayerHost(view);
    const item = host.layer('section-contour').add({ key: 'plate', object: new THREE.Group(), anchor: { nodeId: 'node/pair/plate' } });
    const notified: number[] = [];
    host.subscribe(() => notified.push(renderer.poseRevision));
    const gaps: number[] = [];
    const behind: number[] = []; // pose revisions the labels were re-projected for, against the frame's
    const heights: number[] = [];
    renderer.onFramePresented((frame) => {
      const drawn = new THREE.Vector3().setFromMatrixPosition(item.holder.matrixWorld);
      const part = new THREE.Vector3().setFromMatrixPosition(frameLocalCadToWorld(frame, 'node/pair/plate')!);
      gaps.push(drawn.distanceTo(part));
      heights.push(part.z);
      behind.push(frame.poseRevision - notified.at(-1)!);
    });
    player.setSource({ plan: plan(), modelKey: 'model-1' });
    for (const command of ['next', 'reset'] as const) {
      player.request(command);
      for (let i = 0; i < 30; i++) { rig.clock.now += 16; rig.draw(); }
    }
    expect(new Set(heights.map((z) => z.toFixed(6))).size).toBeGreaterThan(10); // it really was in transition
    expect(Math.max(...heights)).toBeCloseTo(0.045, 9);
    expect(heights.at(-1)).toBeCloseTo(0, 9);
    expect(Math.max(...gaps)).toBeLessThan(1e-9);
    expect(behind.filter((n) => n !== 0)).toEqual([]);
    host.dispose();
    player.request('next');
    expect(() => { rig.clock.now += 16; rig.draw(); }).not.toThrow();
  });
});
