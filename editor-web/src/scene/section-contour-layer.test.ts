// S-03 contour overlay & presented-frame record tests on the real BRepRenderer + SceneLayerHost.
// Uses the same three/webgpu stubbing harness as brep-renderer-frames.test.ts so the scene graph,
// DisplayMatrices, SectionClipController, SceneLayerHost anchoring, and PresentedFrame lifecycle
// all execute the real production code.

import * as THREE from 'three';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { SectionContour, SectionReply, SectionRequest } from '../lib/inspection-contracts';
import type { PreviewData, PreviewPart, PreviewTransform } from '../lib/preview';
import {
  SectionContourController,
  type SectionBindingIdentity,
  type SectionPlaneLocal,
  type SectionTarget,
} from '../lib/section';
import { CAD_TO_GLTF, cadPointToGltf } from './cad-three';
import { displayMatrix } from './explode-pose';
import { LineSegments2 } from './fat-lines';
import { frameIdentity, sameFrame, type FrameContext, type PresentedFrame } from './presented-frame';
import {
  buildSectionContourSegments,
  isPresentedSectionExportEligible,
  SectionContourLayer,
  SECTION_CONTOUR_LAYER_NAME,
  type PresentedSectionContourState,
  type SectionContourViewLike,
} from './section-contour-layer';

vi.mock('three/webgpu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('three/webgpu')>();
  class FakeRenderer {
    domElement = {
      style: {} as Record<string, string>,
      clientWidth: 800,
      clientHeight: 600,
      addEventListener() {},
      removeEventListener() {},
      remove() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    };
    backend = { isWebGPUBackend: true };
    init = () => new Promise<void>(() => {});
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

const { BRepRenderer, OVERLAY_LAYER } = await import('./renderer');
type Renderer = InstanceType<typeof BRepRenderer>;

beforeAll(() => {
  const context = new Proxy({}, { get: () => () => {} });
  vi.stubGlobal('window', { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, getContext: () => context }) });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});
afterAll(() => {
  vi.unstubAllGlobals();
});

// -- fixed scene & contour fixtures -------------------------------------------------------------------

const IDENTITY: PreviewTransform = { origin: [0, 0, 0], x_axis: [1, 0, 0], y_axis: [0, 1, 0], z_axis: [0, 0, 1] };
const TUBE_TRANSFORM: PreviewTransform = { origin: [10, 5, 0], x_axis: [1, 0, 0], y_axis: [0, 1, 0], z_axis: [0, 0, 1] };

function makePart(key: string): PreviewPart {
  const s = 0.02;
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

function makePreview(): PreviewData {
  return {
    parts: new Map([
      ['tube', makePart('tube')],
      ['block', makePart('block')],
    ]),
    nodes: [
      { nodeId: 'node/s03/tube', partKey: 'tube', definitionId: 'def-tube', displayName: 'tube', transform: TUBE_TRANSFORM },
      { nodeId: 'node/s03/block', partKey: 'block', definitionId: 'def-block', displayName: 'block', transform: IDENTITY },
    ],
    missing: [],
  };
}

const BINDING: SectionBindingIdentity = {
  server_instance_id: 'srv-1',
  activation_epoch: 1,
  kernel_epoch: 1,
  binding_id: 'srv-1:1.1.1:1',
};

const TARGET_TUBE: SectionTarget = {
  nodeId: 'node/s03/tube',
  occurrence_key: 'occ/s03/tube',
};

const PLANE_Z30: SectionPlaneLocal = { origin_mm: [0, 0, 30], normal: [0, 0, -1] };

function circleContour(index: number, radiusMm: number, zMm: number, role: 'material' | 'hole', segments = 12): SectionContour {
  const samples: [number, number, number][] = [];
  for (let i = 0; i < segments; i++) {
    const theta = (i / segments) * Math.PI * 2;
    samples.push([radiusMm * Math.cos(theta), radiusMm * Math.sin(theta), zMm]);
  }
  return {
    index,
    closed: true,
    role,
    area: Math.PI * radiusMm * radiusMm,
    samples_3d: samples,
  };
}

const TUBE_CONTOURS: readonly SectionContour[] = [
  circleContour(0, 20, 30, 'material', 12),
  circleContour(1, 12, 30, 'hole', 12),
];

const OPEN_CONTOUR: SectionContour = {
  index: 0,
  closed: false,
  area: null,
  samples_3d: [
    [-10, 0, 30],
    [0, 5, 30],
    [10, 0, 30],
  ],
};

function makeReadyReply(
  req: SectionRequest,
  contours: readonly SectionContour[] = TUBE_CONTOURS,
  areaValid = true,
): SectionReply {
  return {
    server_instance_id: req.server_instance_id,
    activation_epoch: req.activation_epoch,
    kernel_epoch: req.kernel_epoch,
    binding_id: req.binding_id,
    request_id: req.request_id,
    occurrence_key: req.occurrence_key,
    section_session_id: req.section_session_id,
    plane_revision: req.plane_revision,
    ok: true,
    section_status: 'ready',
    contours: contours as [SectionContour, ...SectionContour[]],
    area_valid: areaValid,
    material_area: areaValid ? Math.PI * (400 - 144) : null,
    raw_edge_count: contours.length,
    raw_vertex_count: contours.length,
  } as SectionReply;
}

function makeEmptyReply(req: SectionRequest): SectionReply {
  return {
    server_instance_id: req.server_instance_id,
    activation_epoch: req.activation_epoch,
    kernel_epoch: req.kernel_epoch,
    binding_id: req.binding_id,
    request_id: req.request_id,
    occurrence_key: req.occurrence_key,
    section_session_id: req.section_session_id,
    plane_revision: req.plane_revision,
    ok: true,
    section_status: 'empty',
    contours: [],
    area_valid: false,
    material_area: null,
    raw_edge_count: 0,
    raw_vertex_count: 0,
  };
}

function defaultFrameContext(binding: SectionBindingIdentity | null = BINDING): FrameContext {
  return {
    binding: binding
      ? {
          session: {
            serverInstanceId: binding.server_instance_id,
            workspaceId: 'ws-1',
            notebookKey: 'tube_and_block.py',
            activationEpoch: binding.activation_epoch,
            kernelEpoch: binding.kernel_epoch,
            modelPublishId: 1,
          },
          bindingId: binding.binding_id,
          bindingStatus: 'ready',
        }
      : null,
    explode: null,
  };
}

type Rig = {
  renderer: Renderer;
  view: SectionContourViewLike;
  layer: SectionContourLayer;
  frames: PresentedFrame[];
  records: PresentedSectionContourState[];
  setContext: (ctx: FrameContext) => void;
  draw: (target?: THREE.RenderTarget | null) => void;
};

function createRig(initialContext: FrameContext = defaultFrameContext()): Rig {
  const host = { clientWidth: 800, clientHeight: 600, append() {}, addEventListener() {} } as unknown as HTMLElement;
  const renderer = new BRepRenderer(host, { ssao: false });
  const pipeline = { render() {}, dispose() {} };
  (renderer as unknown as { pipeline: unknown }).pipeline = pipeline;
  renderer.loadPreview(makePreview());

  let ctx = initialContext;
  renderer.setFrameContext(() => ctx);

  const view: SectionContourViewLike = {
    engine: renderer,
    get nodes() {
      return renderer.nodes;
    },
    nodeObject(nodeId: string) {
      return renderer.nodeObject(nodeId);
    },
    getSectionClip() {
      return renderer.getSectionClip();
    },
    onSectionClipChanged(listener) {
      return renderer.onSectionClipChanged(listener);
    },
  };

  const layer = new SectionContourLayer(view);
  const frames: PresentedFrame[] = [];
  const records: PresentedSectionContourState[] = [];
  renderer.onFramePresented((frame) => frames.push(frame));
  layer.onPresented((record) => records.push(record));

  const draw = (target: THREE.RenderTarget | null = null) => {
    renderer.invalidate();
    (renderer as unknown as { render(t?: THREE.RenderTarget | null): void }).render(target);
  };

  return {
    renderer,
    view,
    layer,
    frames,
    records,
    setContext(next) {
      ctx = next;
    },
    draw,
  };
}

// -- tests --------------------------------------------------------------------------------------------

describe('buildSectionContourSegments', () => {
  it('closes closed contours automatically and never closes open contours', () => {
    const closed: SectionContour = {
      index: 0,
      closed: true,
      role: 'material',
      area: 100,
      samples_3d: [
        [0, 0, 30],
        [10, 0, 30],
        [10, 10, 30],
        [0, 10, 30],
      ],
    };
    const closedSegs = buildSectionContourSegments(closed);
    // 4 points -> 4 segments (including closing segment [0,10,30] -> [0,0,30])
    expect(closedSegs).toHaveLength(4 * 6);
    const p0 = cadPointToGltf([0, 0, 30]);
    expect(closedSegs.slice(-3)).toEqual([p0.x, p0.y, p0.z]);

    // Already closed (first === last) must not add a degenerate extra segment.
    const alreadyClosed: SectionContour = {
      ...closed,
      samples_3d: [...closed.samples_3d, [0, 0, 30]],
    };
    expect(buildSectionContourSegments(alreadyClosed)).toHaveLength(4 * 6);

    // Open contour with 3 points -> strictly 2 segments, NEVER closed.
    const openSegs = buildSectionContourSegments(OPEN_CONTOUR);
    expect(openSegs).toHaveLength(2 * 6);
  });
});

describe('SectionContourLayer rendering, anchoring, picking isolation, and presented-frame gating', () => {
  it('draws tube inner/outer rings on OVERLAY_LAYER outside modelRoot, unpickable, and open contours unclosed', async () => {
    const rig = createRig();
    let mode: 'tube' | 'open' = 'tube';
    const ctrl = new SectionContourController({
      binding: BINDING,
      source: 'formal',
      transport: async (req) =>
        mode === 'tube'
          ? makeReadyReply(req, TUBE_CONTOURS, true)
          : makeReadyReply(req, [OPEN_CONTOUR], false),
    });
    rig.layer.bindController(ctrl);

    ctrl.open({ target: TARGET_TUBE, plane: PLANE_Z30 });
    await ctrl.commit();
    rig.draw();

    expect(rig.layer.layer.name).toBe(SECTION_CONTOUR_LAYER_NAME);
    expect(rig.layer.layer.size).toBe(1);

    const lines: LineSegments2[] = [];
    rig.layer.layer.root.traverse((obj) => {
      if (obj instanceof LineSegments2) lines.push(obj);
    });
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => l.name).sort()).toEqual(['section-contour-hole', 'section-contour-material']);
    for (const line of lines) {
      expect(line.userData.pickable).toBe(false);
      expect(line.layers.isEnabled(OVERLAY_LAYER)).toBe(true);
    }

    // Must live outside modelRoot so SceneView.pick / pickMeasurementCandidates never raycast it.
    let foundInModelRoot = false;
    rig.renderer.modelRoot.traverse((obj) => {
      if (obj.name.includes('section-contour')) foundInModelRoot = true;
    });
    expect(foundInModelRoot).toBe(false);

    const presented = rig.layer.presentedState!;
    expect(Object.isFrozen(presented)).toBe(true);
    expect(presented.phase).toBe('ready');
    expect(presented.drawn).toBe(true);
    expect(presented.closed_contour_count).toBe(2);
    expect(presented.open_contour_count).toBe(0);
    expect(presented.area_valid).toBe(true);
    expect(isPresentedSectionExportEligible(presented, rig.renderer.presentedFrame)).toBe(true);

    // Switch to open contour: unclosed, area_valid=false, material_area=null, still export-eligible once presented.
    mode = 'open';
    await ctrl.commit();
    rig.draw();
    const openLines: LineSegments2[] = [];
    rig.layer.layer.root.traverse((obj) => {
      if (obj instanceof LineSegments2) openLines.push(obj);
    });
    expect(openLines).toHaveLength(1);
    expect(openLines[0].name).toBe('section-contour-open');
    expect(openLines[0].userData.closed).toBe(false);
    expect(rig.layer.presentedState?.open_contour_count).toBe(1);
    expect(rig.layer.presentedState?.closed_contour_count).toBe(0);
    expect(rig.layer.presentedState?.area_valid).toBe(false);
    expect(rig.layer.presentedState?.material_area).toBeNull();
    expect(isPresentedSectionExportEligible(rig.layer.presentedState, rig.renderer.presentedFrame)).toBe(true);

    rig.layer.dispose();
    rig.renderer.dispose();
  });

  it('follows target display-matrix movement (explode/reset) in the same frame with zero new queries', async () => {
    const rig = createRig();
    let queryCount = 0;
    const ctrl = new SectionContourController({
      binding: BINDING,
      source: 'formal',
      transport: async (req) => {
        queryCount += 1;
        return makeReadyReply(req);
      },
    });
    rig.layer.bindController(ctrl, { syncWithSectionClip: true });

    rig.renderer.setSectionClip({
      nodeId: TARGET_TUBE.nodeId,
      localOriginMm: PLANE_Z30.origin_mm,
      localNormal: PLANE_Z30.normal,
    });
    ctrl.open({ target: TARGET_TUBE, plane: PLANE_Z30 });
    await ctrl.commit();
    rig.draw();
    expect(queryCount).toBe(1);

    const item = rig.layer.layer.get('active-section-contours')!;
    const originBefore = new THREE.Vector3();
    item.worldPosition(originBefore);

    // Move tube +25 mm along CAD Z via E-03 display matrix (simulating explode step).
    const assembled = rig.renderer.getNodeAssembledMatrix(TARGET_TUBE.nodeId)!;
    const moved = displayMatrix(assembled, [0, 0, 25]);
    rig.renderer.setNodeDisplayMatrices(new Map([[TARGET_TUBE.nodeId, moved]]));
    rig.draw();

    const originMoved = new THREE.Vector3();
    item.worldPosition(originMoved);
    expect(originMoved.z - originBefore.z).toBeCloseTo(0.025, 6);
    expect(originMoved.x - originBefore.x).toBeCloseTo(0, 6);
    expect(originMoved.y - originBefore.y).toBeCloseTo(0, 6);
    // Pose change must issue zero additional kernel queries!
    expect(queryCount).toBe(1);
    expect(rig.layer.presentedState?.frame.poseRevision).toBe(rig.renderer.presentedFrame?.poseRevision);

    // Reset display matrix -> contour returns to assembled pose with zero additional queries.
    rig.renderer.resetNodeDisplayMatrices();
    rig.draw();
    const originReset = new THREE.Vector3();
    item.worldPosition(originReset);
    expect(originReset.distanceTo(originBefore)).toBeLessThan(1e-6);
    expect(queryCount).toBe(1);

    // Verify contour world coordinate matches H = R * D * F for local sample [20, 0, 30] mm.
    const h = new THREE.Matrix4()
      .copy(rig.renderer.modelRoot.matrixWorld)
      .multiply(rig.renderer.getNodeDisplayMatrix(TARGET_TUBE.nodeId)!)
      .multiply(CAD_TO_GLTF);
    const expectedWorld = new THREE.Vector3(20, 0, 30).applyMatrix4(h);
    const actualWorld = cadPointToGltf([20, 0, 30]).applyMatrix4(item.holder.matrixWorld);
    expect(actualWorld.distanceTo(expectedWorld)).toBeLessThan(1e-6);

    rig.layer.dispose();
    rig.renderer.dispose();
  });

  it('enforces "reply arrived but next frame not presented yet" negative case and ignores offscreen renders', async () => {
    const rig = createRig();
    let resolveReply!: (value: unknown) => void;
    const ctrl = new SectionContourController({
      binding: BINDING,
      source: 'formal',
      transport: () => new Promise((resolve) => { resolveReply = resolve; }),
    });
    rig.layer.bindController(ctrl);

    ctrl.open({ target: TARGET_TUBE, plane: PLANE_Z30 });
    const pendingPromise = ctrl.commit();
    const pendingReqId = ctrl.getState().request_id!;
    const pendingRev = ctrl.getState().plane_revision;
    const sessionId = ctrl.getState().section_session_id!;

    // Frame 1 presented while query is still pending.
    rig.draw();
    const frame1 = rig.renderer.presentedFrame!;
    const record1 = rig.layer.presentedState!;
    expect(record1.phase).toBe('pending');
    expect(record1.drawn).toBe(false);
    expect(sameFrame(record1.frame, frameIdentity(frame1))).toBe(true);
    expect(isPresentedSectionExportEligible(record1, frame1)).toBe(false);

    // Reply arrives and updates the scene graph, BEFORE the next on-screen frame is rendered!
    resolveReply(
      makeReadyReply({
        ...BINDING,
        request_id: pendingReqId,
        occurrence_key: TARGET_TUBE.occurrence_key,
        section_session_id: sessionId,
        plane_revision: pendingRev,
        origin_mm: PLANE_Z30.origin_mm,
        normal: PLANE_Z30.normal,
      }),
    );
    await pendingPromise;

    // Scene graph already has the new contours, yet presentedState MUST still be frame 1 (pending)!
    expect(rig.layer.state.phase).toBe('ready');
    expect(rig.layer.layer.size).toBe(1);
    expect(rig.layer.presentedState).toBe(record1);
    expect(rig.layer.presentedState?.phase).toBe('pending');
    expect(rig.layer.presentedState?.frame.frameId).toBe(frame1.frameId);
    expect(isPresentedSectionExportEligible(rig.layer.presentedState, rig.renderer.presentedFrame)).toBe(false);

    // An offscreen render (snapshotPng target) must NOT publish a presented frame record.
    rig.draw({} as THREE.RenderTarget);
    expect(rig.layer.presentedState).toBe(record1);

    // Now render on-screen Frame 2: presentedState advances to ready on frame 2.
    rig.draw();
    const frame2 = rig.renderer.presentedFrame!;
    const record2 = rig.layer.presentedState!;
    expect(frame2.frameId).toBeGreaterThan(frame1.frameId);
    expect(record2.phase).toBe('ready');
    expect(record2.drawn).toBe(true);
    expect(sameFrame(record2.frame, frameIdentity(frame2))).toBe(true);
    expect(isPresentedSectionExportEligible(record2, frame2)).toBe(true);

    rig.layer.dispose();
    rig.renderer.dispose();
  });

  it('marks ready contours as not drawn when layer or anchored holder is hidden, and gates IA-06 eligibility', async () => {
    const rig = createRig();
    let replyMode: 'ready' | 'empty' | 'filtered_empty' = 'ready';
    const ctrl = new SectionContourController({
      binding: BINDING,
      source: 'formal',
      transport: async (req) => {
        if (replyMode === 'ready') return makeReadyReply(req);
        if (replyMode === 'empty') return makeEmptyReply(req);
        return {
          ...makeEmptyReply(req),
          ok: false,
          section_status: 'filtered_empty',
          error_code: 'filtered_empty',
          message: 'edges filtered out',
          raw_edge_count: 2,
          raw_vertex_count: 2,
        };
      },
    });
    rig.layer.bindController(ctrl);

    ctrl.open({ target: TARGET_TUBE, plane: PLANE_Z30 });
    await ctrl.commit();
    rig.draw();
    expect(rig.layer.presentedState?.drawn).toBe(true);
    expect(isPresentedSectionExportEligible(rig.layer.presentedState, rig.renderer.presentedFrame)).toBe(true);

    // Hiding the layer must mark drawn=false and block IA-06 admission.
    rig.layer.visible = false;
    rig.draw();
    expect(rig.layer.presentedState?.drawn).toBe(false);
    expect(isPresentedSectionExportEligible(rig.layer.presentedState, rig.renderer.presentedFrame)).toBe(false);
    rig.layer.visible = true;
    rig.draw();
    expect(rig.layer.presentedState?.drawn).toBe(true);

    // Clearing the scene removes the anchor node -> SceneLayerHost.follow() hides holder -> drawn=false!
    rig.renderer.clearScene();
    rig.draw();
    const item = rig.layer.layer.get('active-section-contours')!;
    expect(item.holder.visible).toBe(false);
    expect(rig.layer.presentedState?.drawn).toBe(false);
    expect(isPresentedSectionExportEligible(rig.layer.presentedState, rig.renderer.presentedFrame)).toBe(false);

    // Reload scene -> anchor returns -> holder visible again -> drawn=true.
    rig.renderer.loadPreview(makePreview());
    rig.draw();
    expect(item.holder.visible).toBe(true);
    expect(rig.layer.presentedState?.drawn).toBe(true);

    // Valid empty (0/0) presented -> layer cleared, drawn=true, export-eligible.
    replyMode = 'empty';
    await ctrl.commit();
    rig.draw();
    expect(rig.layer.layer.size).toBe(0);
    expect(rig.layer.presentedState?.phase).toBe('empty');
    expect(rig.layer.presentedState?.drawn).toBe(true);
    expect(rig.layer.presentedState?.raw_edge_count).toBe(0);
    expect(rig.layer.presentedState?.raw_vertex_count).toBe(0);
    expect(isPresentedSectionExportEligible(rig.layer.presentedState, rig.renderer.presentedFrame)).toBe(true);

    // Classified failure (filtered_empty) -> layer empty, drawn=false, export REJECTED.
    replyMode = 'filtered_empty';
    await ctrl.commit();
    rig.draw();
    expect(rig.layer.presentedState?.phase).toBe('filtered_empty');
    expect(rig.layer.presentedState?.drawn).toBe(false);
    expect(isPresentedSectionExportEligible(rig.layer.presentedState, rig.renderer.presentedFrame)).toBe(false);

    // Binding or session epoch mismatch on frame vs presented contour -> export REJECTED.
    replyMode = 'ready';
    await ctrl.commit();
    rig.setContext(defaultFrameContext({ ...BINDING, binding_id: 'srv-1:1.1.2:2' }));
    rig.draw();
    expect(isPresentedSectionExportEligible(rig.layer.presentedState, rig.renderer.presentedFrame)).toBe(false);
    rig.setContext(defaultFrameContext({ ...BINDING, kernel_epoch: BINDING.kernel_epoch + 1 }));
    rig.draw();
    expect(isPresentedSectionExportEligible(rig.layer.presentedState, rig.renderer.presentedFrame)).toBe(false);
    rig.setContext(defaultFrameContext({ ...BINDING, activation_epoch: BINDING.activation_epoch + 1 }));
    rig.draw();
    expect(isPresentedSectionExportEligible(rig.layer.presentedState, rig.renderer.presentedFrame)).toBe(false);

    // Closed section once presented -> export eligible again.
    rig.setContext(defaultFrameContext(BINDING));
    ctrl.close();
    rig.draw();
    expect(rig.layer.layer.size).toBe(0);
    expect(rig.layer.presentedState?.active).toBe(false);
    expect(rig.layer.presentedState?.phase).toBe('closed');
    expect(rig.layer.presentedState?.drawn).toBe(true);
    expect(isPresentedSectionExportEligible(rig.layer.presentedState, rig.renderer.presentedFrame)).toBe(true);

    rig.layer.dispose();
    rig.renderer.dispose();
  });

  it('rejects active injected-source contours for IA-06 formal export eligibility', async () => {
    const rig = createRig();
    const ctrl = new SectionContourController({
      binding: BINDING,
      source: 'injected',
      transport: async (req) => makeReadyReply(req),
    });
    rig.layer.bindController(ctrl);

    ctrl.open({ target: TARGET_TUBE, plane: PLANE_Z30 });
    await ctrl.commit();
    rig.draw();

    expect(rig.layer.presentedState?.phase).toBe('ready');
    expect(rig.layer.presentedState?.source).toBe('injected');
    expect(rig.layer.presentedState?.drawn).toBe(true);
    expect(isPresentedSectionExportEligible(rig.layer.presentedState, rig.renderer.presentedFrame)).toBe(false);

    rig.layer.dispose();
    rig.renderer.dispose();
  });

  it('records reused_from_plane_revision on cancelDrag snapshot reuse and rejects export when restoring a failed commit', async () => {
    const rig = createRig();
    let failNext = false;
    const ctrl = new SectionContourController({
      binding: BINDING,
      source: 'formal',
      transport: async (req) => {
        if (!failNext) return makeReadyReply(req);
        return {
          ...makeEmptyReply(req),
          ok: false,
          section_status: 'contact_only',
          error_code: 'contact_only',
          message: 'vertex contact only',
          raw_edge_count: 0,
          raw_vertex_count: 1,
        };
      },
    });
    rig.layer.bindController(ctrl);

    ctrl.open({ target: TARGET_TUBE, plane: PLANE_Z30 });
    await ctrl.commit(PLANE_Z30);
    const rev30 = ctrl.getState().plane_revision;
    rig.draw();
    expect(rig.layer.presentedState?.reused_from_plane_revision).toBeNull();
    expect(isPresentedSectionExportEligible(rig.layer.presentedState, rig.renderer.presentedFrame)).toBe(true);

    // Drag then cancel -> reuses Z30 snapshot with reused_from_plane_revision recorded.
    ctrl.updateDrag({ origin_mm: [0, 0, 35], normal: [0, 0, -1] });
    ctrl.cancelDrag();
    rig.draw();
    expect(rig.layer.presentedState?.phase).toBe('ready');
    expect(rig.layer.presentedState?.reused_from_plane_revision).toBe(rev30);
    expect(rig.layer.presentedState?.drawn).toBe(true);
    expect(isPresentedSectionExportEligible(rig.layer.presentedState, rig.renderer.presentedFrame)).toBe(true);

    // Commit Z35 failing with contact_only, drag to Z40, then cancel -> restores Z35 failure, NOT Z30 ready.
    failNext = true;
    await ctrl.commit({ origin_mm: [0, 0, 35], normal: [0, 0, -1] });
    const rev35 = ctrl.getState().plane_revision;
    ctrl.updateDrag({ origin_mm: [0, 0, 40], normal: [0, 0, -1] });
    ctrl.cancelDrag();
    rig.draw();
    expect(rig.layer.layer.size).toBe(0);
    expect(rig.layer.presentedState?.phase).toBe('contact_only');
    expect(rig.layer.presentedState?.reused_from_plane_revision).toBe(rev35);
    expect(rig.layer.presentedState?.drawn).toBe(false);
    expect(isPresentedSectionExportEligible(rig.layer.presentedState, rig.renderer.presentedFrame)).toBe(false);

    rig.layer.dispose();
    rig.renderer.dispose();
  });
});
