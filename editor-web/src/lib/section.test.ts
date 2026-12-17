import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SectionContour, SectionReply, SectionRequest } from './inspection-contracts';
import type { PreviewState } from './preview-state';
import {
  bindingIdentityFromPreviewState,
  normalizeSectionPlane,
  sameBindingIdentity,
  sameLocalSectionPlane,
  SectionContourController,
  type SectionBindingIdentity,
  type SectionPlaneLocal,
  type SectionTarget,
} from './section';

// -- test fixtures ------------------------------------------------------------------------------------

const BINDING_A: SectionBindingIdentity = {
  server_instance_id: 'srv-1',
  activation_epoch: 1,
  kernel_epoch: 1,
  binding_id: 'srv-1:1.1.1:1',
};

const TARGET_TUBE: SectionTarget = {
  nodeId: 'node/s03/tube',
  occurrence_key: 'occ/s03/tube',
};

const TARGET_BLOCK: SectionTarget = {
  nodeId: 'node/s03/block',
  occurrence_key: 'occ/s03/block',
};

const PLANE_Z30: SectionPlaneLocal = { origin_mm: [0, 0, 30], normal: [0, 0, -1] };
const PLANE_Z35: SectionPlaneLocal = { origin_mm: [0, 0, 35], normal: [0, 0, -1] };
const PLANE_Z40: SectionPlaneLocal = { origin_mm: [0, 0, 40], normal: [0, 0, -1] };
const PLANE_Z15: SectionPlaneLocal = { origin_mm: [0, 0, 15], normal: [0, 0, -1] };

/** Build a circular closed contour of radius `r` mm at local z = `zMm`. */
function circleContour(
  index: number,
  radiusMm: number,
  zMm: number,
  role: 'material' | 'hole',
  segments = 16,
): SectionContour {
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
  circleContour(0, 20, 30, 'material'),
  circleContour(1, 12, 30, 'hole'),
];

const TUBE_MATERIAL_AREA = Math.PI * (20 * 20 - 12 * 12);

const OPEN_CONTOUR: SectionContour = {
  index: 0,
  closed: false,
  area: null,
  samples_3d: [
    [-10, 0, 0],
    [0, 5, 0],
    [10, 0, 0],
  ],
};

function identityOf(req: SectionRequest) {
  return {
    server_instance_id: req.server_instance_id,
    activation_epoch: req.activation_epoch,
    kernel_epoch: req.kernel_epoch,
    binding_id: req.binding_id,
    request_id: req.request_id,
    occurrence_key: req.occurrence_key,
    section_session_id: req.section_session_id,
    plane_revision: req.plane_revision,
  };
}

function readyReply(
  req: SectionRequest,
  contours: readonly SectionContour[] = TUBE_CONTOURS,
  options?: { areaValid?: boolean; materialArea?: number | null; rawEdges?: number; rawVertices?: number },
): SectionReply {
  const areaValid = options?.areaValid ?? true;
  return {
    ...identityOf(req),
    ok: true,
    section_status: 'ready',
    contours: contours as [SectionContour, ...SectionContour[]],
    area_valid: areaValid,
    material_area: areaValid ? (options?.materialArea ?? TUBE_MATERIAL_AREA) : null,
    raw_edge_count: options?.rawEdges ?? contours.length,
    raw_vertex_count: options?.rawVertices ?? contours.length,
  } as SectionReply;
}

function emptyReply(req: SectionRequest): SectionReply {
  return {
    ...identityOf(req),
    ok: true,
    section_status: 'empty',
    contours: [],
    area_valid: false,
    material_area: null,
    raw_edge_count: 0,
    raw_vertex_count: 0,
  };
}

type DeferredCall = {
  request: SectionRequest;
  signal: AbortSignal;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
};

function createDeferredTransport() {
  const calls: DeferredCall[] = [];
  const transport = (request: SectionRequest, signal: AbortSignal): Promise<unknown> =>
    new Promise<unknown>((resolve, reject) => {
      calls.push({ request, signal, resolve, reject });
    });
  return { transport, calls };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
});

// -- tests --------------------------------------------------------------------------------------------

describe('section plane and binding helpers', () => {
  it('normalizes local planes and rejects zero or non-finite normals/origins', () => {
    const plane = normalizeSectionPlane({ origin_mm: [0, 0, 30], normal: [0, 0, -5] });
    expect(plane.origin_mm).toEqual([0, 0, 30]);
    expect(plane.normal).toEqual([0, 0, -1]);
    expect(sameLocalSectionPlane(plane, PLANE_Z30)).toBe(true);
    expect(() => normalizeSectionPlane({ origin_mm: [0, 0, 30], normal: [0, 0, 0] })).toThrow();
    expect(() => normalizeSectionPlane({ origin_mm: [NaN, 0, 0], normal: [0, 0, 1] })).toThrow();
    expect(() => normalizeSectionPlane({ origin_mm: [0, 0, 0], normal: [Infinity, 0, 0] })).toThrow();
  });

  it('extracts binding identity only from complete + ready preview states', () => {
    const base: PreviewState = {
      serverInstanceId: 'srv-1',
      workspaceId: 'ws-1',
      notebookKey: 'tube.py',
      activationEpoch: 2,
      kernelEpoch: 3,
      transportSeq: 9,
      modelPublishId: 4,
      modelSource: 'kernel',
      publishStatus: 'complete',
      publishReason: null,
      bindingId: 'srv-1:2.3.4:1',
      bindingStatus: 'ready',
      planStatus: 'absent',
      planRevision: null,
      plan: null,
      planError: null,
    };
    const extracted = bindingIdentityFromPreviewState(base);
    expect(extracted).toEqual({
      server_instance_id: 'srv-1',
      activation_epoch: 2,
      kernel_epoch: 3,
      binding_id: 'srv-1:2.3.4:1',
    });
    expect(sameBindingIdentity(extracted, { ...extracted! })).toBe(true);
    expect(bindingIdentityFromPreviewState({ ...base, bindingStatus: 'pending' })).toBeNull();
    expect(bindingIdentityFromPreviewState({ ...base, bindingStatus: 'display_only', bindingId: null })).toBeNull();
    expect(bindingIdentityFromPreviewState({ ...base, publishStatus: 'partial' })).toBeNull();
    expect(bindingIdentityFromPreviewState(null)).toBeNull();
  });
});

describe('SectionContourController fixed-response classification & contract validation', () => {
  it('accepts a tube fixed response with inner and outer closed rings and freezes state', async () => {
    const ctrl = new SectionContourController({
      binding: BINDING_A,
      source: 'formal',
      transport: async (req) => readyReply(req),
    });

    ctrl.open({ target: TARGET_TUBE, plane: PLANE_Z30 });
    const state = await ctrl.commit();

    expect(state.active).toBe(true);
    expect(state.phase).toBe('ready');
    expect(state.source).toBe('formal');
    expect(state.section_status).toBe('ready');
    expect(state.contours).toHaveLength(2);
    expect(state.contours[0].closed).toBe(true);
    expect(state.contours[0].closed && state.contours[0].role).toBe('material');
    expect(state.contours[1].closed).toBe(true);
    expect(state.contours[1].closed && state.contours[1].role).toBe('hole');
    expect(state.area_valid).toBe(true);
    expect(state.material_area).toBeCloseTo(TUBE_MATERIAL_AREA, 6);
    expect(state.raw_edge_count).toBe(2);
    expect(state.raw_vertex_count).toBe(2);
    expect(Object.isFrozen(state)).toBe(true);
    expect(Object.isFrozen(state.contours)).toBe(true);
    expect(Object.isFrozen(state.contours[0])).toBe(true);
  });

  it('accepts open contours without fabricating closure or area, and rejects open contour with area/role', async () => {
    let payloadFactory: (req: SectionRequest) => unknown = (req) =>
      readyReply(req, [OPEN_CONTOUR], { areaValid: false, materialArea: null, rawEdges: 1, rawVertices: 2 });

    const ctrl = new SectionContourController({
      binding: BINDING_A,
      transport: async (req) => payloadFactory(req),
    });
    ctrl.open({ target: TARGET_TUBE, plane: PLANE_Z30 });

    const validOpen = await ctrl.commit();
    expect(validOpen.phase).toBe('ready');
    expect(validOpen.contours).toHaveLength(1);
    expect(validOpen.contours[0].closed).toBe(false);
    expect(validOpen.contours[0].area).toBeNull();
    expect(validOpen.area_valid).toBe(false);
    expect(validOpen.material_area).toBeNull();

    // Open contour with fabricated area or role must be rejected as protocol_error.
    payloadFactory = (req) => ({
      ...readyReply(req, [OPEN_CONTOUR], { areaValid: false, materialArea: null }),
      contours: [{ ...OPEN_CONTOUR, area: 12.5 }],
    });
    const badArea = await ctrl.commit();
    expect(badArea.phase).toBe('protocol_error');
    expect(badArea.contours).toHaveLength(0);

    payloadFactory = (req) => ({
      ...readyReply(req, [OPEN_CONTOUR], { areaValid: false, materialArea: null }),
      contours: [{ ...OPEN_CONTOUR, role: 'material' }],
    });
    const badRole = await ctrl.commit();
    expect(badRole.phase).toBe('protocol_error');
    expect(badRole.contours).toHaveLength(0);

    // ready with area_valid: true while containing an open contour must be rejected.
    payloadFactory = (req) => ({
      ...readyReply(req, [OPEN_CONTOUR], { areaValid: true, materialArea: 50 }),
    });
    const badAreaValid = await ctrl.commit();
    expect(badAreaValid.phase).toBe('protocol_error');
    expect(badAreaValid.area_valid).toBe(false);
    expect(badAreaValid.material_area).toBeNull();
  });

  it('accepts empty section ONLY with raw_edge_count=0 and raw_vertex_count=0, rejecting all invalid variants', async () => {
    let factory: (req: SectionRequest) => unknown = (req) => emptyReply(req);
    const ctrl = new SectionContourController({
      binding: BINDING_A,
      transport: async (req) => factory(req),
    });
    ctrl.open({ target: TARGET_TUBE, plane: { origin_mm: [0, 0, 65], normal: [0, 0, 1] } });

    const validEmpty = await ctrl.commit();
    expect(validEmpty.phase).toBe('empty');
    expect(validEmpty.section_status).toBe('empty');
    expect(validEmpty.raw_edge_count).toBe(0);
    expect(validEmpty.raw_vertex_count).toBe(0);
    expect(validEmpty.contours).toHaveLength(0);
    expect(validEmpty.area_valid).toBe(false);
    expect(validEmpty.material_area).toBeNull();

    // Per 03 §10.3 handover acceptance: 0/1, 2/0, null/0, missing fields, string "0", and ready+[].
    const invalidCases: Array<{ name: string; build: (req: SectionRequest) => unknown }> = [
      {
        name: 'empty with 0/1',
        build: (req) => ({ ...emptyReply(req), raw_edge_count: 0, raw_vertex_count: 1 }),
      },
      {
        name: 'empty with 2/0',
        build: (req) => ({ ...emptyReply(req), raw_edge_count: 2, raw_vertex_count: 0 }),
      },
      {
        name: 'empty with null/0',
        build: (req) => ({ ...emptyReply(req), raw_edge_count: null, raw_vertex_count: 0 }),
      },
      {
        name: 'empty missing raw_edge_count',
        build: (req) => {
          const copy = { ...emptyReply(req) } as Record<string, unknown>;
          delete copy.raw_edge_count;
          return copy;
        },
      },
      {
        name: 'empty missing raw_vertex_count',
        build: (req) => {
          const copy = { ...emptyReply(req) } as Record<string, unknown>;
          delete copy.raw_vertex_count;
          return copy;
        },
      },
      {
        name: 'empty with string "0"',
        build: (req) => ({ ...emptyReply(req), raw_edge_count: '0', raw_vertex_count: 0 }),
      },
      {
        name: 'ready with empty contours array',
        build: (req) => ({
          ...identityOf(req),
          ok: true,
          section_status: 'ready',
          contours: [],
          area_valid: false,
          material_area: null,
          raw_edge_count: 1,
          raw_vertex_count: 0,
        }),
      },
    ];

    for (const tc of invalidCases) {
      factory = tc.build;
      const state = await ctrl.commit();
      expect(state.phase, tc.name).toBe('protocol_error');
      expect(state.section_status, tc.name).toBeNull();
      expect(state.contours, tc.name).toHaveLength(0);
    }
  });

  it('preserves each classified failure status and raw counts without masquerading as empty', async () => {
    const cases: Array<{
      status: 'contact_only' | 'filtered_empty' | 'incomplete' | 'precision_unmet' | 'budget_exceeded' | 'solve_failed';
      rawEdges: number | null;
      rawVertices: number | null;
      message: string;
    }> = [
      { status: 'contact_only', rawEdges: 0, rawVertices: 1, message: 'plane touches vertex only' },
      { status: 'filtered_empty', rawEdges: 3, rawVertices: 2, message: 'all edges filtered out' },
      { status: 'incomplete', rawEdges: 2, rawVertices: 2, message: 'unresolved intersection edges' },
      { status: 'precision_unmet', rawEdges: 1, rawVertices: 0, message: 'chord error bound unmet' },
      { status: 'budget_exceeded', rawEdges: 4, rawVertices: 4, message: 'sampling budget exhausted' },
      { status: 'solve_failed', rawEdges: null, rawVertices: null, message: 'kernel section failed' },
    ];

    for (const tc of cases) {
      const ctrl = new SectionContourController({
        binding: BINDING_A,
        transport: async (req) => ({
          ...identityOf(req),
          ok: false,
          section_status: tc.status,
          error_code: tc.status,
          message: tc.message,
          contours: [],
          area_valid: false,
          material_area: null,
          raw_edge_count: tc.rawEdges,
          raw_vertex_count: tc.rawVertices,
        }),
      });
      ctrl.open({ target: TARGET_TUBE, plane: PLANE_Z30 });
      const state = await ctrl.commit();

      expect(state.phase, tc.status).toBe(tc.status);
      expect(state.section_status, tc.status).toBe(tc.status);
      expect(state.error_code, tc.status).toBe(tc.status);
      expect(state.message, tc.status).toBe(tc.message);
      expect(state.raw_edge_count, tc.status).toBe(tc.rawEdges);
      expect(state.raw_vertex_count, tc.status).toBe(tc.rawVertices);
      expect(state.contours, tc.status).toHaveLength(0);
    }
  });

  it('handles generic section_error replies (with full or partial identity echo) distinctly from empty', async () => {
    const ctrl = new SectionContourController({
      binding: BINDING_A,
      transport: async () => ({
        ok: false,
        error_code: 'stale_model',
        message: 'binding superseded on server',
      }),
    });
    ctrl.open({ target: TARGET_TUBE, plane: PLANE_Z30 });
    const state = await ctrl.commit();
    expect(state.phase).toBe('query_error');
    expect(state.section_status).toBeNull();
    expect(state.error_code).toBe('stale_model');
    expect(state.message).toBe('binding superseded on server');
  });

  it('rejects any reply whose echoed identity differs from the current request', async () => {
    const tamperFields: Array<{ name: string; tamper: (req: SectionRequest) => Partial<SectionRequest> }> = [
      { name: 'server_instance_id', tamper: () => ({ server_instance_id: 'srv-other' }) },
      { name: 'activation_epoch', tamper: (r) => ({ activation_epoch: r.activation_epoch + 1 }) },
      { name: 'kernel_epoch', tamper: (r) => ({ kernel_epoch: r.kernel_epoch + 1 }) },
      { name: 'binding_id', tamper: () => ({ binding_id: 'srv-1:1.1.2:2' }) },
      { name: 'request_id', tamper: (r) => ({ request_id: r.request_id + 99 }) },
      { name: 'occurrence_key', tamper: () => ({ occurrence_key: TARGET_BLOCK.occurrence_key }) },
      { name: 'section_session_id', tamper: () => ({ section_session_id: 'section-foreign' }) },
      { name: 'plane_revision', tamper: (r) => ({ plane_revision: r.plane_revision + 1 }) },
    ];

    for (const tc of tamperFields) {
      const ctrl = new SectionContourController({
        binding: BINDING_A,
        transport: async (req) => ({
          ...readyReply(req),
          ...tc.tamper(req),
        }),
      });
      ctrl.open({ target: TARGET_TUBE, plane: PLANE_Z30 });
      const state = await ctrl.commit();
      expect(state.phase, tc.name).toBe('protocol_error');
      expect(state.contours, tc.name).toHaveLength(0);
    }
  });
});

describe('SectionContourController ordering, drag invalidation, debounce, target & model switches', () => {
  it('drops late success, late error, late corrupt payload, and aborted rejections from older requests', async () => {
    const { transport, calls } = createDeferredTransport();
    const ctrl = new SectionContourController({ binding: BINDING_A, transport });
    ctrl.open({ target: TARGET_TUBE, plane: PLANE_Z30 });

    const p1 = ctrl.commit(PLANE_Z30);
    const p2 = ctrl.commit(PLANE_Z15);
    expect(calls).toHaveLength(2);
    expect(calls[0].signal.aborted).toBe(true);
    expect(calls[1].signal.aborted).toBe(false);
    expect(calls[1].request.request_id).toBeGreaterThan(calls[0].request.request_id);

    // Newer request resolves first.
    const z15Contours = [circleContour(0, 20, 15, 'material'), circleContour(1, 12, 15, 'hole')];
    calls[1].resolve(readyReply(calls[1].request, z15Contours));
    await p2;
    expect(ctrl.getState().phase).toBe('ready');
    expect(ctrl.getState().plane?.origin_mm[2]).toBe(15);

    // Older request arrives late with a corrupt payload: must be silently ignored, NOT protocol_error.
    const versionBefore = ctrl.getState().state_version;
    calls[0].resolve({ completely: 'corrupt' });
    await p1;
    expect(ctrl.getState().phase).toBe('ready');
    expect(ctrl.getState().plane?.origin_mm[2]).toBe(15);
    expect(ctrl.getState().state_version).toBe(versionBefore);

    // Also verify aborted rejection never becomes transport_error.
    const p3 = ctrl.commit(PLANE_Z35);
    const p4 = ctrl.commit(PLANE_Z30);
    expect(calls[2].signal.aborted).toBe(true);
    calls[2].reject(new Error('aborted by client'));
    await p3;
    expect(ctrl.getState().phase).toBe('pending');
    expect(ctrl.getState().error_code).toBeNull();

    calls[3].resolve(readyReply(calls[3].request));
    await p4;
    expect(ctrl.getState().phase).toBe('ready');
  });

  it('clears contours immediately when a new drag starts before release and drops in-flight replies', async () => {
    const { transport, calls } = createDeferredTransport();
    const ctrl = new SectionContourController({ binding: BINDING_A, transport });
    ctrl.open({ target: TARGET_TUBE, plane: PLANE_Z30 });

    const p1 = ctrl.commit(PLANE_Z30);
    expect(ctrl.getState().phase).toBe('pending');

    // User starts dragging again without releasing: must abort in-flight, clear contours, issue 0 new requests.
    const dragState = ctrl.updateDrag(PLANE_Z35);
    expect(dragState.phase).toBe('dragging');
    expect(dragState.contours).toHaveLength(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].signal.aborted).toBe(true);

    // Even if the in-flight request resolves late during the drag, it cannot flash old contours.
    calls[0].resolve(readyReply(calls[0].request));
    await p1;
    expect(ctrl.getState().phase).toBe('dragging');
    expect(ctrl.getState().contours).toHaveLength(0);
  });

  it('returns to the exact same numerical plane without letting an earlier round overwrite the new round', async () => {
    const { transport, calls } = createDeferredTransport();
    const ctrl = new SectionContourController({ binding: BINDING_A, transport });
    ctrl.open({ target: TARGET_TUBE, plane: PLANE_Z30 });

    // Round 1 at z=30
    const pRound1 = ctrl.commit(PLANE_Z30);
    const req1 = calls[0].request;

    // User drags away to z=35 and back to the exact same z=30 and commits round 2.
    ctrl.updateDrag(PLANE_Z35);
    ctrl.updateDrag(PLANE_Z30);
    const pRound2 = ctrl.commit(PLANE_Z30);
    const req2 = calls[1].request;

    expect(req2.origin_mm).toEqual(req1.origin_mm);
    expect(req2.normal).toEqual(req1.normal);
    expect(req2.plane_revision).toBeGreaterThan(req1.plane_revision);
    expect(req2.request_id).toBeGreaterThan(req1.request_id);

    // Round 1's late reply for z=30 arrives while round 2 for z=30 is pending -> must be discarded!
    calls[0].resolve(readyReply(req1));
    await pRound1;
    expect(ctrl.getState().phase).toBe('pending');
    expect(ctrl.getState().contours).toHaveLength(0);

    // Round 2 resolves -> accepted.
    calls[1].resolve(readyReply(req2));
    await pRound2;
    expect(ctrl.getState().phase).toBe('ready');
    expect(ctrl.getState().request_id).toBe(req2.request_id);
    expect(ctrl.getState().plane_revision).toBe(req2.plane_revision);
  });

  it('restores last committed snapshot on cancelDrag with reused_from_plane_revision while rejecting prior rounds', async () => {
    const { transport, calls } = createDeferredTransport();
    const ctrl = new SectionContourController({ binding: BINDING_A, transport });
    ctrl.open({ target: TARGET_TUBE, plane: PLANE_Z30 });

    const p1 = ctrl.commit(PLANE_Z30);
    calls[0].resolve(readyReply(calls[0].request));
    await p1;
    const committedRev = ctrl.getState().plane_revision;
    expect(ctrl.getState().phase).toBe('ready');
    expect(ctrl.getState().reused_from_plane_revision).toBeNull();

    // Drag to z=35 then cancel -> restores z=30 contours under a fresh plane_revision.
    ctrl.updateDrag(PLANE_Z35);
    expect(ctrl.getState().phase).toBe('dragging');
    expect(ctrl.getState().contours).toHaveLength(0);

    const restored = ctrl.cancelDrag();
    expect(restored.phase).toBe('ready');
    expect(restored.plane?.origin_mm).toEqual([0, 0, 30]);
    expect(restored.plane_revision).toBeGreaterThan(committedRev);
    expect(restored.reused_from_plane_revision).toBe(committedRev);
    expect(restored.contours).toHaveLength(2);
    expect(calls).toHaveLength(1);
  });

  it('never falls back to an older ready plane on cancelDrag after a newer failed commit', async () => {
    const { transport, calls } = createDeferredTransport();
    const ctrl = new SectionContourController({ binding: BINDING_A, transport });
    ctrl.open({ target: TARGET_TUBE, plane: PLANE_Z30 });

    // Commit Z30 -> ready
    const p30 = ctrl.commit(PLANE_Z30);
    calls[0].resolve(readyReply(calls[0].request));
    await p30;
    expect(ctrl.getState().phase).toBe('ready');

    // Commit Z35 -> contact_only (failed)
    const p35 = ctrl.commit(PLANE_Z35);
    const req35 = calls[1].request;
    calls[1].resolve({
      ...identityOf(req35),
      ok: false,
      section_status: 'contact_only',
      error_code: 'contact_only',
      message: 'plane touches vertex only',
      contours: [],
      area_valid: false,
      material_area: null,
      raw_edge_count: 0,
      raw_vertex_count: 1,
    });
    await p35;
    expect(ctrl.getState().phase).toBe('contact_only');

    // Drag to Z40 then cancel -> must restore Z35 as contact_only, NEVER Z30 ready!
    ctrl.updateDrag(PLANE_Z40);
    const restored = ctrl.cancelDrag();
    expect(restored.plane?.origin_mm).toEqual([0, 0, 35]);
    expect(restored.phase).toBe('contact_only');
    expect(restored.section_status).toBe('contact_only');
    expect(restored.contours).toHaveLength(0);
    expect(restored.raw_edge_count).toBe(0);
    expect(restored.raw_vertex_count).toBe(1);
    expect(restored.plane_revision).toBeGreaterThan(req35.plane_revision);
    expect(restored.reused_from_plane_revision).toBe(req35.plane_revision);
    expect(calls).toHaveLength(2);

    // Also verify a client-side invalid_request commit supersedes lastCommit so cancelDrag cannot revert to Z30.
    const pInvalid = await ctrl.commit(PLANE_Z35, { samples_per_edge: 1 });
    expect(pInvalid.phase).toBe('query_error');
    expect(pInvalid.error_code).toBe('invalid_request');
    ctrl.updateDrag(PLANE_Z40);
    const restoredAfterInvalid = ctrl.cancelDrag();
    expect(restoredAfterInvalid.plane?.origin_mm).toEqual([0, 0, 35]);
    expect(restoredAfterInvalid.phase).toBe('query_error');
    expect(restoredAfterInvalid.error_code).toBe('invalid_request');
    expect(restoredAfterInvalid.contours).toHaveLength(0);
  });

  it('requeries the last pending plane on cancelDrag instead of restoring an older ready plane, dropping stale replies', async () => {
    const { transport, calls } = createDeferredTransport();
    const ctrl = new SectionContourController({ binding: BINDING_A, transport });
    ctrl.open({ target: TARGET_TUBE, plane: PLANE_Z30 });

    // Commit Z30 -> ready
    const p30 = ctrl.commit(PLANE_Z30);
    calls[0].resolve(readyReply(calls[0].request));
    await p30;
    expect(ctrl.getState().phase).toBe('ready');

    // Commit Z35 (leaves it unsettled / pending)
    const p35Old = ctrl.commit(PLANE_Z35);
    const req35Old = calls[1].request;

    // Drag to Z40 -> aborts req35Old
    ctrl.updateDrag(PLANE_Z40);
    expect(calls[1].signal.aborted).toBe(true);

    // Cancel drag -> must NOT restore Z30 ready; must issue a fresh Z35 query under a newer revision/request_id.
    const afterCancel = ctrl.cancelDrag();
    expect(afterCancel.plane?.origin_mm).toEqual([0, 0, 35]);
    expect(afterCancel.phase).toBe('pending');
    expect(afterCancel.contours).toHaveLength(0);
    expect(afterCancel.reused_from_plane_revision).toBeNull();
    expect(calls).toHaveLength(3);
    const req35Fresh = calls[2].request;
    expect(req35Fresh.origin_mm).toEqual([0, 0, 35]);
    expect(req35Fresh.plane_revision).toBeGreaterThan(req35Old.plane_revision);
    expect(req35Fresh.request_id).toBeGreaterThan(req35Old.request_id);

    // Late reply for the earlier Z35 commit (same numerical value, older round) must be discarded.
    calls[1].resolve(readyReply(req35Old));
    await p35Old;
    expect(ctrl.getState().phase).toBe('pending');
    expect(ctrl.getState().contours).toHaveLength(0);

    // Fresh Z35 reply resolves -> accepted cleanly.
    const z35Contours = [circleContour(0, 20, 35, 'material'), circleContour(1, 12, 35, 'hole')];
    calls[2].resolve(readyReply(req35Fresh, z35Contours));
    await flushMicrotasks();
    expect(ctrl.getState().phase).toBe('ready');
    expect(ctrl.getState().plane?.origin_mm).toEqual([0, 0, 35]);
    expect(ctrl.getState().request_id).toBe(req35Fresh.request_id);
    expect(ctrl.getState().reused_from_plane_revision).toBeNull();
  });

  it('requeries the debounced plane on cancelDrag instead of restoring an older ready plane', async () => {
    vi.useFakeTimers();
    const { transport, calls } = createDeferredTransport();
    const ctrl = new SectionContourController({ binding: BINDING_A, transport, debounceMs: 120 });
    ctrl.open({ target: TARGET_TUBE, plane: PLANE_Z30 });

    // Commit Z30 -> ready
    const p30 = ctrl.commit(PLANE_Z30);
    calls[0].resolve(readyReply(calls[0].request));
    await p30;
    expect(ctrl.getState().phase).toBe('ready');
    expect(calls).toHaveLength(1);

    // Wheel/key nudge to Z35 enters debouncing; 50 ms later (before 120 ms fires) start drag to Z40.
    ctrl.scheduleCommit(PLANE_Z35);
    expect(ctrl.getState().phase).toBe('debouncing');
    const debouncedRev = ctrl.getState().plane_revision;
    vi.advanceTimersByTime(50);
    expect(calls).toHaveLength(1);

    ctrl.updateDrag(PLANE_Z40);
    expect(ctrl.getState().phase).toBe('dragging');

    // Esc cancels drag -> must restore Z35 as pending (fresh query), NEVER Z30 ready!
    const afterCancel = ctrl.cancelDrag();
    expect(afterCancel.plane?.origin_mm).toEqual([0, 0, 35]);
    expect(afterCancel.phase).toBe('pending');
    expect(afterCancel.contours).toHaveLength(0);
    expect(afterCancel.reused_from_plane_revision).toBeNull();
    expect(afterCancel.plane_revision).toBeGreaterThan(debouncedRev);
    expect(calls).toHaveLength(2);
    expect(calls[1].request.origin_mm).toEqual([0, 0, 35]);

    // Cancelled debounce timer must not fire a duplicate query later.
    vi.advanceTimersByTime(500);
    expect(calls).toHaveLength(2);

    // Fresh Z35 reply resolves cleanly.
    const z35Contours = [circleContour(0, 20, 35, 'material'), circleContour(1, 12, 35, 'hole')];
    calls[1].resolve(readyReply(calls[1].request, z35Contours));
    await flushMicrotasks();
    expect(ctrl.getState().phase).toBe('ready');
    expect(ctrl.getState().plane?.origin_mm).toEqual([0, 0, 35]);
    expect(ctrl.getState().contours).toHaveLength(2);
    expect(ctrl.getState().reused_from_plane_revision).toBeNull();
  });

  it('debounces rapid wheel/key nudges and cancels pending timers on target switch, binding change, or close', async () => {
    vi.useFakeTimers();
    const { transport, calls } = createDeferredTransport();
    const ctrl = new SectionContourController({ binding: BINDING_A, transport, debounceMs: 120 });
    ctrl.open({ target: TARGET_TUBE, plane: PLANE_Z30 });

    ctrl.scheduleCommit({ origin_mm: [0, 0, 31], normal: [0, 0, -1] });
    expect(ctrl.getState().phase).toBe('debouncing');
    vi.advanceTimersByTime(60);
    ctrl.scheduleCommit({ origin_mm: [0, 0, 32], normal: [0, 0, -1] });
    vi.advanceTimersByTime(60);
    expect(calls).toHaveLength(0);

    vi.advanceTimersByTime(60);
    expect(calls).toHaveLength(1);
    expect(calls[0].request.origin_mm).toEqual([0, 0, 32]);
    calls[0].resolve(readyReply(calls[0].request));
    await flushMicrotasks();
    expect(ctrl.getState().phase).toBe('ready');

    // Pending debounce timer cleared on target switch.
    ctrl.scheduleCommit({ origin_mm: [0, 0, 33], normal: [0, 0, -1] });
    ctrl.setTarget(TARGET_BLOCK, PLANE_Z15);
    vi.advanceTimersByTime(500);
    expect(calls).toHaveLength(1);

    // Pending debounce timer cleared on binding change.
    ctrl.scheduleCommit({ origin_mm: [0, 0, 16], normal: [0, 0, -1] });
    ctrl.setBinding({ ...BINDING_A, binding_id: 'srv-1:1.1.2:2' });
    vi.advanceTimersByTime(500);
    expect(calls).toHaveLength(1);

    // Pending debounce timer cleared on close.
    ctrl.scheduleCommit({ origin_mm: [0, 0, 17], normal: [0, 0, -1] });
    ctrl.close();
    vi.advanceTimersByTime(500);
    expect(calls).toHaveLength(1);
  });

  it('switches session on target switch and keeps request_id strictly monotonic across sessions', async () => {
    const { transport, calls } = createDeferredTransport();
    const ctrl = new SectionContourController({ binding: BINDING_A, transport });
    ctrl.open({ target: TARGET_TUBE, plane: PLANE_Z30 });
    const session1 = ctrl.getState().section_session_id;

    const pTube = ctrl.commit(PLANE_Z30);
    const reqTube = calls[0].request;

    ctrl.setTarget(TARGET_BLOCK, PLANE_Z15);
    const session2 = ctrl.getState().section_session_id;
    expect(session2).not.toBe(session1);

    const pBlock = ctrl.commit(PLANE_Z15);
    const reqBlock = calls[1].request;
    expect(reqBlock.request_id).toBeGreaterThan(reqTube.request_id);
    expect(reqBlock.occurrence_key).toBe(TARGET_BLOCK.occurrence_key);

    // Late tube success AND late tube error must not overwrite block query.
    calls[0].resolve(readyReply(reqTube));
    await pTube;
    expect(ctrl.getState().target?.nodeId).toBe(TARGET_BLOCK.nodeId);
    expect(ctrl.getState().phase).toBe('pending');

    calls[1].resolve(emptyReply(reqBlock));
    await pBlock;
    expect(ctrl.getState().phase).toBe('empty');
  });

  it('treats same binding identity as no-op and retires queries on any binding/session epoch change', async () => {
    const { transport, calls } = createDeferredTransport();
    const ctrl = new SectionContourController({ binding: BINDING_A, transport });
    ctrl.open({ target: TARGET_TUBE, plane: PLANE_Z30 });
    const p1 = ctrl.commit(PLANE_Z30);
    calls[0].resolve(readyReply(calls[0].request));
    await p1;

    // Same binding (e.g. LOD swap or theme change) must keep contours intact and issue no query.
    const versionBefore = ctrl.getState().state_version;
    ctrl.setBinding({ ...BINDING_A });
    expect(ctrl.getState().phase).toBe('ready');
    expect(ctrl.getState().contours).toHaveLength(2);
    expect(ctrl.getState().state_version).toBe(versionBefore);

    // Each of the 4 binding fields changing must retire state and drop late replies.
    const mutations: SectionBindingIdentity[] = [
      { ...BINDING_A, binding_id: 'srv-1:1.1.2:2' },
      { ...BINDING_A, kernel_epoch: 2 },
      { ...BINDING_A, activation_epoch: 2 },
      { ...BINDING_A, server_instance_id: 'srv-2' },
    ];
    for (const nextBinding of mutations) {
      const pPending = ctrl.commit(PLANE_Z30);
      const pendingCall = calls[calls.length - 1];
      ctrl.setBinding(nextBinding);
      expect(ctrl.getState().phase).toBe('idle');
      expect(ctrl.getState().contours).toHaveLength(0);
      expect(pendingCall.signal.aborted).toBe(true);

      pendingCall.resolve(readyReply(pendingCall.request));
      await pPending;
      expect(ctrl.getState().phase).toBe('idle');
      expect(ctrl.getState().contours).toHaveLength(0);
    }

    // Setting binding to null closes the gate; commit reports not_ready without hitting transport.
    const countBefore = calls.length;
    ctrl.setBinding(null);
    const state = await ctrl.commit(PLANE_Z30);
    expect(calls).toHaveLength(countBefore);
    expect(state.phase).toBe('query_error');
    expect(state.error_code).toBe('not_ready');
  });

  it('ignores pose-only S-02 clip updates (explode/reset) without bumping plane_revision or requerying', async () => {
    const { transport, calls } = createDeferredTransport();
    const ctrl = new SectionContourController({ binding: BINDING_A, transport });
    ctrl.open({ target: TARGET_TUBE, plane: PLANE_Z30 });
    const p1 = ctrl.commit(PLANE_Z30);
    calls[0].resolve(readyReply(calls[0].request));
    await p1;

    const revBefore = ctrl.getState().plane_revision;
    const versionBefore = ctrl.getState().state_version;

    // Simulate explode step & reset: S-02 SectionClipState.revision changes, but local SSOT is identical.
    ctrl.syncFromClipState({
      nodeId: TARGET_TUBE.nodeId,
      localOriginMm: [0, 0, 30],
      localNormal: [0, 0, -1],
    });
    expect(ctrl.getState().plane_revision).toBe(revBefore);
    expect(ctrl.getState().state_version).toBe(versionBefore);
    expect(ctrl.getState().phase).toBe('ready');
    expect(calls).toHaveLength(1);

    // Changing local origin invalidates contours immediately.
    ctrl.syncFromClipState({
      nodeId: TARGET_TUBE.nodeId,
      localOriginMm: [0, 0, 35],
      localNormal: [0, 0, -1],
    });
    expect(ctrl.getState().phase).toBe('dragging');
    expect(ctrl.getState().plane_revision).toBe(revBefore + 1);
    expect(ctrl.getState().contours).toHaveLength(0);

    // Switching to another node via syncFromClipState without a real occurrenceKey must NEVER
    // fabricate occurrence_key from nodeId or issue a query.
    ctrl.syncFromClipState(
      {
        nodeId: TARGET_BLOCK.nodeId,
        localOriginMm: [0, 0, 10],
        localNormal: [0, 0, -1],
      },
      { mode: 'commit' },
    );
    expect(ctrl.getState().target).toBeNull();
    expect(ctrl.getState().phase).toBe('query_error');
    expect(ctrl.getState().error_code).toBe('not_ready');
    expect(calls).toHaveLength(1);

    // Repeated pose-only sync without occurrenceKey while idle must be a no-op (no version churn).
    ctrl.syncFromClipState({ nodeId: TARGET_BLOCK.nodeId, localOriginMm: [0, 0, 10], localNormal: [0, 0, -1] });
    const idleVersion = ctrl.getState().state_version;
    ctrl.syncFromClipState({ nodeId: TARGET_BLOCK.nodeId, localOriginMm: [0, 0, 10], localNormal: [0, 0, -1] });
    expect(ctrl.getState().state_version).toBe(idleVersion);

    // Clearing S-02 clip closes the contour controller.
    ctrl.syncFromClipState(null);
    expect(ctrl.getState().active).toBe(false);
    expect(ctrl.getState().phase).toBe('closed');
  });
});
