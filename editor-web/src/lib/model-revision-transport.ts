/** IA-05's minimal transport for E-02b's stable model revision.
 *
 * The server route `/api/model/revision` takes the current `inspection-http-1` binding identity plus a page-monotonic
 * `request_id`, and returns the `ModelRevision.to_wire()` answer only when the binding, preview model and source /
 * parameter signature have not changed during verification.  This module owns the wire validation on the page side:
 * every echoed identity value must match the request, a verified revision must be a `sha256:` digest, and an
 * unverifiable answer carries explainable problems.
 */

import type { CurrentModelRevision } from './inspection-record';
import type { PreviewState } from './preview-state';

export type ModelRevisionRequest = {
  readonly server_instance_id: string;
  readonly activation_epoch: number;
  readonly kernel_epoch: number;
  readonly binding_id: string;
  readonly request_id: number;
};

export type ModelRevisionProblem = {
  readonly code?: string;
  readonly message: string;
  readonly file?: string;
};

export type ModelRevisionAnswer = {
  readonly status: 'verified' | 'unverifiable';
  readonly modelRevision: string | null;
  readonly problems: readonly ModelRevisionProblem[];
  readonly notebook?: string;
  /** The wire form of E-02b's revision (manifest included) for evidence/diagnostics. */
  readonly wire: unknown;
};

export type RevisionLoadResult =
  | { readonly ok: true; readonly revision: ModelRevisionAnswer }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly status: number };

const SHA256 = /^sha256:[0-9a-f]{64}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** The request identity for *state* at *requestId*; null until the model has a queryable binding. */
export function modelRevisionRequest(state: PreviewState, requestId: number): ModelRevisionRequest | null {
  if (state.publishStatus !== 'complete' || state.bindingStatus !== 'ready' || state.bindingId === null) return null;
  if (!isCount(requestId)) return null;
  return Object.freeze({
    server_instance_id: state.serverInstanceId,
    activation_epoch: state.activationEpoch,
    kernel_epoch: state.kernelEpoch,
    binding_id: state.bindingId,
    request_id: requestId,
  });
}

/** `CurrentModelRevision` for `checkRecordRevision`, from a verified/unverifiable wire answer. */
export function currentRevisionOf(answer: ModelRevisionAnswer): CurrentModelRevision {
  return {
    status: answer.status,
    model_revision: answer.modelRevision ?? null,
    problems: answer.problems,
  };
}

function parseProblems(value: unknown): ModelRevisionProblem[] | null {
  if (!Array.isArray(value)) return null;
  const problems: ModelRevisionProblem[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item['message'] !== 'string') return null;
    if (item['code'] !== undefined && typeof item['code'] !== 'string') return null;
    if (item['file'] !== undefined && typeof item['file'] !== 'string') return null;
    problems.push(Object.freeze({
      ...(typeof item['code'] === 'string' ? { code: item['code'] } : {}),
      message: item['message'],
      ...(typeof item['file'] === 'string' ? { file: item['file'] } : {}),
    }));
  }
  return problems;
}

function failure(status: number, code: string, message: string): RevisionLoadResult {
  return Object.freeze({ ok: false, status, code, message });
}

/** Ask the server for the stable revision of *request*'s binding and validate the reply. */
export async function requestModelRevision(
  request: ModelRevisionRequest,
  init: { readonly fetchImpl?: typeof fetch; readonly signal?: AbortSignal } = {},
): Promise<RevisionLoadResult> {
  let response: Response;
  try {
    response = await (init.fetchImpl ?? fetch)('/api/model/revision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
      ...(init.signal ? { signal: init.signal } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'network error';
    return failure(0, 'transport_error', message);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return failure(response.status, 'protocol_error', 'the revision answer is not JSON');
  }
  if (!isRecord(body)) return failure(response.status, 'protocol_error', 'the revision answer is not an object');
  if (body['ok'] !== true) {
    const code = typeof body['error_code'] === 'string' ? body['error_code'] : 'protocol_error';
    const message = typeof body['message'] === 'string' ? body['message'] : 'the revision request was refused';
    return failure(response.status, code, message);
  }
  if (response.status !== 200) return failure(response.status, 'protocol_error', 'an ok revision answer must be HTTP 200');
  const echoed = ['server_instance_id', 'activation_epoch', 'kernel_epoch', 'binding_id', 'request_id'] as const;
  for (const field of echoed) {
    if (body[field] !== request[field]) {
      return failure(response.status, 'protocol_error', `the revision answer echoed a different ${field}`);
    }
  }
  const raw = body['model_revision'];
  if (!isRecord(raw)) return failure(response.status, 'protocol_error', 'the revision answer has no model_revision');
  if (raw['status'] !== 'verified' && raw['status'] !== 'unverifiable') {
    return failure(response.status, 'protocol_error', 'the revision status is neither verified nor unverifiable');
  }
  const problems = parseProblems(raw['problems'] ?? []);
  if (problems === null) return failure(response.status, 'protocol_error', 'the revision problems are malformed');
  const revision = raw['model_revision'];
  if (raw['status'] === 'verified') {
    if (typeof revision !== 'string' || !SHA256.test(revision)) {
      return failure(response.status, 'protocol_error', 'a verified revision must be a sha256 digest');
    }
  } else if (revision !== null && revision !== undefined) {
    return failure(response.status, 'protocol_error', 'an unverifiable revision must not carry a digest');
  }
  const notebook = body['notebook'];
  if (notebook !== undefined && typeof notebook !== 'string') {
    return failure(response.status, 'protocol_error', 'the revision notebook is not a string');
  }
  return Object.freeze({
    ok: true,
    revision: Object.freeze({
      status: raw['status'],
      modelRevision: raw['status'] === 'verified' ? revision as string : null,
      problems: Object.freeze(problems),
      ...(typeof notebook === 'string' ? { notebook } : {}),
      wire: raw,
    }),
  });
}
