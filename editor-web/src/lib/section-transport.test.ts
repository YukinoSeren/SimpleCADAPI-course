import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SectionRequest } from './inspection-contracts';
import { SectionContourController } from './section';
import { querySectionContours } from './section-transport';

const binding = { server_instance_id: 'srv', activation_epoch: 1, kernel_epoch: 3, binding_id: 'binding-a' };
const target = { nodeId: 'node/tube', occurrence_key: 'occ/tube' };
const plane = { origin_mm: [0, 0, 30], normal: [0, 0, 1] } as const;
const empty = {
  ok: true, section_status: 'empty', contours: [], area_valid: false, material_area: null,
  raw_edge_count: 0, raw_vertex_count: 0,
};

function controller() {
  const ctrl = new SectionContourController({ binding, source: 'formal', transport: querySectionContours });
  ctrl.open({ target, plane });
  return ctrl;
}

function respond(status: number, fields: Record<string, unknown>) {
  const stub = vi.fn<typeof fetch>(async (_url, init) => {
    const req: SectionRequest = JSON.parse(String(init?.body));
    return Response.json({
      ...binding,
      request_id: req.request_id,
      occurrence_key: req.occurrence_key,
      section_session_id: req.section_session_id,
      plane_revision: req.plane_revision,
      ...fields,
    }, { status });
  });
  vi.stubGlobal('fetch', stub);
  return stub;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('formal section HTTP transport', () => {
  it('keeps one page id across distinct section sessions and sends the committed local plane and sampling', async () => {
    const stub = respond(200, empty);
    const sampling = { samples_per_edge: 32, max_chord_error_mm: 0.01 };
    const first = await controller().commit(plane, sampling);
    const second = await controller().commit();
    expect(first).toMatchObject({ source: 'formal', phase: 'empty', raw_edge_count: 0, raw_vertex_count: 0 });
    expect(first.section_session_id).not.toBe(second.section_session_id);
    const [url, init] = stub.mock.calls[0];
    expect(url).toBe('/api/section/contours');
    expect(init?.method).toBe('POST');
    const headers = new Headers(init?.headers);
    expect(headers.get('Content-Type')).toBe('application/json');
    const page = headers.get('X-Sca-Client-Session');
    expect(page).toBeTruthy();
    expect(new Headers(stub.mock.calls[1][1]?.headers).get('X-Sca-Client-Session')).toBe(page);
    expect(JSON.parse(String(init?.body))).toEqual({
      ...binding, ...plane, ...sampling, occurrence_key: target.occurrence_key,
      request_id: first.request_id, plane_revision: first.plane_revision, section_session_id: first.section_session_id,
    });
  });

  it('accepts an open contour without fabricating a closed area', async () => {
    const contour = { index: 0, closed: false, area: null, samples_3d: [[0, 0, 30], [2, 1, 30]] };
    respond(200, { ...empty, section_status: 'ready', raw_edge_count: 1, raw_vertex_count: 2, contours: [contour] });
    const result = await controller().commit();
    expect(result).toMatchObject({ phase: 'ready', contours: [contour], area_valid: false, material_area: null });
  });

  it.each([
    [422, 'contact_only', 0, 1],
    [422, 'filtered_empty', 3, 2],
    [422, 'incomplete', null, 2],
    [422, 'precision_unmet', 2, 0],
    [422, 'budget_exceeded', 4, 4],
    [500, 'solve_failed', null, null],
  ] as const)('retains HTTP %i %s evidence and diagnostics', async (status, classification, edges, vertices) => {
    const fields = {
      ...empty, ok: false, section_status: classification, error_code: classification,
      raw_edge_count: edges, raw_vertex_count: vertices, message: 'section diagnostic',
    };
    respond(status, fields);
    expect(await controller().commit()).toMatchObject({
      phase: classification, section_status: classification, error_code: classification, message: fields.message,
      raw_edge_count: edges, raw_vertex_count: vertices, contours: [], area_valid: false, material_area: null,
    });
  });

  it('keeps an unclassified binding refusal distinct from a solver failure', async () => {
    respond(409, { ok: false, error_code: 'stale_model', message: 'binding retired' });
    expect(await controller().commit()).toMatchObject({
      phase: 'query_error', section_status: null, error_code: 'stale_model', message: 'binding retired',
    });
  });

  it.each([
    { raw_vertex_count: 1 },
    { raw_edge_count: 2 },
    { raw_edge_count: null },
    { raw_edge_count: undefined },
    { raw_vertex_count: '0' },
    { section_status: 'ready' },
    { occurrence_key: 'occ/other' },
  ])('rejects invalid empty geometry or identity %j via S-03 validation', async (invalid) => {
    respond(200, { ...empty, ...invalid });
    expect(await controller().commit()).toMatchObject({ phase: 'protocol_error', section_status: null, contours: [] });
  });

  it('checks identity on a structured HTTP failure, too', async () => {
    respond(500, {
      ...empty, ok: false, section_status: 'solve_failed', error_code: 'solve_failed',
      message: 'solver failed', binding_id: 'other',
    });
    expect((await controller().commit()).phase).toBe('protocol_error');
  });

  it.each([
    [500, empty],
    [422, { ...empty, ok: false, section_status: 'solve_failed', error_code: 'solve_failed', message: 'failure' }],
    [200, { ok: false, error_code: 'stale_model', message: 'binding retired' }],
  ] as const)('rejects a body that contradicts HTTP %i', async (status, body) => {
    respond(status, body);
    expect((await controller().commit()).phase).toBe('protocol_error');
  });

  it('distinguishes malformed JSON from a network failure', async () => {
    const stub = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('not JSON'))
      .mockRejectedValueOnce(new TypeError('offline'));
    vi.stubGlobal('fetch', stub);
    const ctrl = controller();
    expect((await ctrl.commit()).phase).toBe('protocol_error');
    expect(await ctrl.commit()).toMatchObject({ phase: 'query_error', error_code: 'transport_error', message: 'offline' });
  });

  it('aborts the retired fetch during drag and ignores its late same-plane error after recommit', async () => {
    let finish!: (response: Response) => void;
    const stale = new Promise<Response>((resolve) => { finish = resolve; });
    const stub = respond(200, empty).mockReturnValueOnce(stale);
    const ctrl = controller();
    const first = ctrl.commit();
    const signal = stub.mock.calls[0][1]?.signal;
    expect(signal?.aborted).toBe(false);
    ctrl.updateDrag(plane);
    expect(signal?.aborted).toBe(true);
    expect(stub).toHaveBeenCalledTimes(1);
    const latest = await ctrl.commit();
    expect(latest.phase).toBe('empty');
    finish(Response.json({ ok: false, error_code: 'superseded', message: 'old' }, { status: 409 }));
    await first;
    expect(ctrl.getState()).toBe(latest);
  });
});
