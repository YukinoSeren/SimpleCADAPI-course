import { describe, expect, it, vi } from 'vitest';

import fixture from '../../../test/fixtures/preview_state/pair.json';
import { currentRevisionOf, modelRevisionRequest, requestModelRevision, type ModelRevisionRequest } from './model-revision-transport';
import { parsePreviewState } from './preview-state';

const SHA = `sha256:${'a'.repeat(64)}`;
const request: ModelRevisionRequest = {
  server_instance_id: 'server-a',
  activation_epoch: 1,
  kernel_epoch: 1,
  binding_id: 'server-a:1.1.1:1',
  request_id: 7,
};

function answer(fields: Record<string, unknown> = {}, status = 200): Response {
  return Response.json({
    ok: true,
    ...request,
    notebook: 'pair.py',
    model_revision: {
      format: 'simplecadapi.model-revision',
      version: 1,
      status: 'verified',
      model_revision: SHA,
      problems: [],
      manifest: { notebook: 'pair.py', files: [] },
    },
    ...fields,
  }, { status });
}

function stub(fetchImpl: typeof fetch) {
  vi.stubGlobal('fetch', fetchImpl);
  return fetchImpl;
}

describe('stable model revision transport', () => {
  it('forms a request only for a complete publish with a ready binding', () => {
    const bound = parsePreviewState(fixture.bound);
    expect(bound.ok).toBe(true);
    if (bound.ok) {
      expect(modelRevisionRequest(bound.value, 3)).toEqual({
        server_instance_id: bound.value.serverInstanceId,
        activation_epoch: bound.value.activationEpoch,
        kernel_epoch: bound.value.kernelEpoch,
        binding_id: bound.value.bindingId,
        request_id: 3,
      });
      expect(modelRevisionRequest(bound.value, -1)).toBeNull();
    }
    const pending = parsePreviewState(fixture.pending);
    expect(pending.ok).toBe(true);
    if (pending.ok) expect(modelRevisionRequest(pending.value, 3)).toBeNull();
  });

  it('posts the inspected binding identity and validates the echoed answer', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => answer());
    stub(fetchImpl);
    const result = await requestModelRevision(request);
    expect(result).toEqual({
      ok: true,
      revision: {
        status: 'verified',
        modelRevision: SHA,
        notebook: 'pair.py',
        problems: [],
        wire: expect.objectContaining({ status: 'verified', model_revision: SHA }),
      },
    });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('/api/model/revision');
    expect(init?.method).toBe('POST');
    expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json');
    expect(JSON.parse(String(init?.body))).toEqual(request);
    expect(currentRevisionOf(result.ok ? result.revision : ({} as never))).toMatchObject({ status: 'verified', model_revision: SHA });
  });

  it('accepts an unverifiable answer with its problems', async () => {
    stub(async () => answer({
      model_revision: {
        status: 'unverifiable',
        model_revision: null,
        problems: [{ code: 'dynamic-import', message: 'importlib.import_module(...): not declared', file: 'pair.py' }],
        manifest: {},
      },
    }));
    const result = await requestModelRevision(request);
    expect(result).toMatchObject({
      ok: true,
      revision: { status: 'unverifiable', modelRevision: null, problems: [{ code: 'dynamic-import', message: expect.any(String), file: 'pair.py' }] },
    });
  });

  it.each([
    ['another binding', { binding_id: 'server-a:1.1.2:1' }],
    ['another request', { request_id: 8 }],
    ['another server', { server_instance_id: 'server-b' }],
  ])('rejects an answer echoing %s as a protocol error', async (_label, fields) => {
    stub(async () => answer(fields));
    expect(await requestModelRevision(request)).toMatchObject({ ok: false, code: 'protocol_error' });
  });

  it.each([
    ['verified without a digest', { status: 'verified', model_revision: null, problems: [] }],
    ['verified with a bad digest', { status: 'verified', model_revision: 'md5:x', problems: [] }],
    ['unverifiable with a digest', { status: 'unverifiable', model_revision: SHA, problems: [] }],
    ['bad status', { status: 'unknown', model_revision: null, problems: [] }],
    ['bad problems', { status: 'unverifiable', model_revision: null, problems: [{ code: 1 }] }],
  ])('rejects malformed wire revision (%s)', async (_label, modelRevision) => {
    stub(async () => answer({ model_revision: modelRevision }));
    expect(await requestModelRevision(request)).toMatchObject({ ok: false, code: 'protocol_error' });
  });

  it('surfaces server refusals with their code and classifies transport failures', async () => {
    stub(async () => Response.json({ ok: false, error_code: 'stale_model', message: 'binding changed', ...request }, { status: 409 }));
    expect(await requestModelRevision(request)).toEqual({ ok: false, status: 409, code: 'stale_model', message: 'binding changed' });

    stub(async () => new Response('not json', { status: 502 }));
    expect(await requestModelRevision(request)).toMatchObject({ ok: false, code: 'protocol_error', status: 502 });

    stub(async () => { throw new TypeError('offline'); });
    expect(await requestModelRevision(request)).toMatchObject({ ok: false, code: 'transport_error', message: 'offline' });

    stub(async () => answer({}, 201));
    expect(await requestModelRevision(request)).toMatchObject({ ok: false, code: 'protocol_error' });
  });
});
