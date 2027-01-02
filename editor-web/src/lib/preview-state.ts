/** The publish state the editor server sends with every frame of the model (`simplecadapi.editor.publish_state`).
 *
 * A `preview` frame carries it as `state`, and a `preview.state` frame carries it alone when only the state changed
 * (a failure, a new kernel, a plan edit).  The page applies a state before it decides whether the model bytes need
 * reloading, so an `unchanged` model still moves the state on.
 *
 * Exact queries (measure, section) are allowed only when three things hold for the same model: the server took a
 * complete publish, its binding was confirmed queryable (`ready`, not only `pending`), and this viewport shows that
 * model.  A lost connection, a state of an older transport sequence, a new kernel or a new activation all close the
 * gate until those hold again.
 *
 * A page takes states only from the server instance the current connection's `hello` announced: a frame of an older
 * connection or of another server process (one that was restarted, or one still answering through a proxy) is
 * dropped, whatever its counters say, because counters of different instances cannot be compared.
 */

import { parseResolvedPlan, type Checked, type ResolvedExplodePlan } from '@/lib/explode-steps';

export const PREVIEW_STATE_SCHEMA = 'sca-preview-state-2';

export type PublishStatus = 'waiting' | 'complete' | 'partial' | 'no_product' | 'failed' | 'unknown';
export type BindingStatus = 'none' | 'display_only' | 'pending' | 'ready';
export type PlanStatus = 'waiting' | 'absent' | 'ready' | 'invalid';
export type ModelSource = 'none' | 'cache' | 'kernel' | 'external';
export type PlanError = { code: string; message: string; stepIndex?: number; stepId?: string; path?: readonly string[] };

export type PreviewState = {
  readonly serverInstanceId: string;
  readonly workspaceId: string;
  readonly notebookKey: string | null;
  readonly activationEpoch: number;
  readonly kernelEpoch: number;
  readonly transportSeq: number;
  readonly modelPublishId: number;
  readonly modelSource: ModelSource;
  readonly publishStatus: PublishStatus;
  readonly publishReason: string | null;
  readonly bindingId: string | null;
  readonly bindingStatus: BindingStatus;
  readonly planStatus: PlanStatus;
  readonly planRevision: string | null;
  /** Checked in full (`parseResolvedPlan`); present exactly when `planStatus` is `ready`. */
  readonly plan: ResolvedExplodePlan | null;
  readonly planError: PlanError | null;
};

const PUBLISH: readonly PublishStatus[] = ['waiting', 'complete', 'partial', 'no_product', 'failed', 'unknown'];
const BINDING: readonly BindingStatus[] = ['none', 'display_only', 'pending', 'ready'];
const PLAN: readonly PlanStatus[] = ['waiting', 'absent', 'ready', 'invalid'];
const SOURCE: readonly ModelSource[] = ['none', 'cache', 'kernel', 'external'];

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isTextOrNull = (value: unknown): value is string | null => value === null || isText(value);
const oneOf = <T extends string>(values: readonly T[], value: unknown): value is T => typeof value === 'string' && (values as readonly string[]).includes(value);

function parsePlanError(value: unknown): PlanError | null | undefined {
  if (value === null) return null;
  if (!isRecord(value) || !isText(value['code']) || typeof value['message'] !== 'string') return undefined;
  const path = value['path'];
  return Object.freeze({
    code: value['code'],
    message: value['message'],
    ...(isCount(value['step_index']) ? { stepIndex: value['step_index'] } : {}),
    ...(typeof value['step_id'] === 'string' ? { stepId: value['step_id'] } : {}),
    ...(Array.isArray(path) && path.every((segment) => typeof segment === 'string') ? { path: Object.freeze([...path]) } : {}),
  });
}

/** Check a state as the server sent it; anything inconsistent rejects the whole state. */
export function parsePreviewState(value: unknown): Checked<PreviewState> {
  if (!isRecord(value)) return fail('the preview state is not an object');
  if (value['schema'] !== PREVIEW_STATE_SCHEMA) return fail(`unsupported preview state schema: ${String(value['schema'])}`);
  const v = value;
  if (!isText(v['server_instance_id']) || !isText(v['workspace_id']) || !isTextOrNull(v['notebook_key'])) return fail('bad session identity');
  for (const key of ['activation_epoch', 'kernel_epoch', 'transport_seq', 'model_publish_id'] as const) {
    if (!isCount(v[key])) return fail(`${key} is not a non-negative integer`);
  }
  if (!oneOf(SOURCE, v['model_source'])) return fail('bad model_source');
  if (!oneOf(PUBLISH, v['publish_status'])) return fail('bad publish_status');
  if (!(v['publish_reason'] === null || typeof v['publish_reason'] === 'string')) return fail('bad publish_reason');
  if (!oneOf(BINDING, v['binding_status']) || !isTextOrNull(v['binding_id'])) return fail('bad binding');
  const bound = v['binding_status'] === 'pending' || v['binding_status'] === 'ready';
  if (bound !== (v['binding_id'] !== null)) return fail('a binding id goes with a pending or ready binding, and only with it');
  if (bound && v['publish_status'] !== 'complete') return fail('only a complete publish is bound');
  if (!oneOf(PLAN, v['plan_status']) || !isTextOrNull(v['plan_revision'])) return fail('bad plan state');
  const planError = parsePlanError(v['plan_error']);
  if (planError === undefined) return fail('bad plan_error');
  let plan: ResolvedExplodePlan | null = null;
  if (v['plan_status'] === 'ready') {
    const checked = parseResolvedPlan(v['plan']);
    if (!checked.ok) return fail(`the published plan is not usable: ${checked.error}`);
    if (checked.value.planRevision !== v['plan_revision']) return fail('the plan and its revision differ');
    if (planError !== null) return fail('a ready plan has no error');
    plan = checked.value;
  } else if (v['plan'] !== null || v['plan_revision'] !== null) {
    return fail(`a ${v['plan_status']} plan carries no plan`);
  } else if ((v['plan_status'] === 'invalid') !== (planError !== null)) {
    return fail('an invalid plan, and only it, says why');
  }
  return {
    ok: true,
    value: Object.freeze({
      serverInstanceId: v['server_instance_id'],
      workspaceId: v['workspace_id'],
      notebookKey: v['notebook_key'],
      activationEpoch: v['activation_epoch'] as number,
      kernelEpoch: v['kernel_epoch'] as number,
      transportSeq: v['transport_seq'] as number,
      modelPublishId: v['model_publish_id'] as number,
      modelSource: v['model_source'],
      publishStatus: v['publish_status'],
      publishReason: v['publish_reason'] as string | null,
      bindingId: v['binding_id'],
      bindingStatus: v['binding_status'],
      planStatus: v['plan_status'],
      planRevision: v['plan_revision'],
      plan,
      planError,
    }),
  };
}

/** Whether *incoming* may replace *held*: a state of another server instance than *held*'s may (its counters start
 * over; the store has already checked that the current connection announced that instance); within one instance an
 * older transport sequence, activation or kernel never does.  The same sequence again (a replay, a resync) is applied:
 * it describes the same model. */
export function isNewerOrSame(held: PreviewState | null, incoming: PreviewState): boolean {
  if (held === null || held.serverInstanceId !== incoming.serverInstanceId) return true;
  if (incoming.transportSeq < held.transportSeq) return false;
  if (incoming.activationEpoch < held.activationEpoch) return false;
  return !(incoming.activationEpoch === held.activationEpoch && incoming.kernelEpoch < held.kernelEpoch);
}

/** The model a state describes: the same key means the same publish attempt of the same kernel and server. */
export const modelKeyOf = (state: PreviewState): string =>
  `${state.serverInstanceId}|${state.activationEpoch}|${state.kernelEpoch}|${state.modelPublishId}`;

/** The identity whose change invalidates in-flight inspection operations (publish/binding state, not the plan). */
const gateIdentity = (state: PreviewState): string =>
  `${modelKeyOf(state)}|${state.publishStatus}|${state.bindingStatus}|${state.bindingId ?? ''}`;

export type InspectionGate =
  | { readonly allowed: true; readonly state: PreviewState }
  | { readonly allowed: false; readonly reason: 'disconnected' | 'no-state' | 'publish' | 'binding' | 'viewport' };

/** `foreign`: a state of a server instance the current connection did not announce (an older connection's, a
 * restarted server's), or one that came before the connection's `hello`. */
export type Arrival = 'applied' | 'stale' | 'foreign' | 'invalid' | 'legacy';

/** The page's applied publish state, what its viewport shows, and the gate for exact queries. */
export class PreviewStateStore {
  private held: PreviewState | null = null;
  private shown: string | null = null;
  private connected = false;
  /** The server instance the current connection's `hello` announced; `null` before it, and after the stream closes. */
  private instance: string | null = null;
  /** Bumped when the connection or the gate-relevant model identity changes; long operations compare it across awaits. */
  private _invalidation = 0;
  private readonly listeners = new Set<() => void>();

  /** Monotonic token that changes on disconnect/reconnect or a different publish/binding, even if the later state
   * describes the same binding again (a replay after reconnect). */
  get invalidation(): number {
    return this._invalidation;
  }

  private review: PreviewState | null = null;
  get state(): PreviewState | null {
    return this.review ?? this.held;
  }
  get reviewing() { return this.review !== null; }
  get official() { return this.held; }

  /** A read-only pair never advances the live WebSocket watermark. */
  showReview(side: PreviewState | null) {
    if (side && (!this.held || !this.connected || !this.shown ||
      side.serverInstanceId !== this.held.serverInstanceId || side.kernelEpoch !== this.held.kernelEpoch ||
      side.activationEpoch !== this.held.activationEpoch || side.planRevision !== this.held.planRevision ||
      side.notebookKey !== this.held.notebookKey || side.workspaceId !== this.held.workspaceId ||
      side.publishStatus !== 'complete' || side.bindingStatus !== 'ready' || !side.bindingId?.startsWith('ai-'))) {
      throw new Error('预览已失效');
    }
    this.review=side;
    this._invalidation++;
    this.update(this.held,this.shown,true);
  }

  /** Take the `state` of a frame.  `stale` or `foreign`: an older frame, or one of another server instance or
   * connection: nothing of it may be shown; `legacy`: a server that sends
   * no state (the model is shown, nothing is queryable); `invalid`: a state that does not check out (dropped, the gate
   * closes). */
  receive(raw: unknown): Arrival {
    if (raw === undefined) {
      if (this.held !== null) this._invalidation += 1;
      this.update(null, this.shown);
      return 'legacy';
    }
    const parsed = parsePreviewState(raw);
    if (!parsed.ok) {
      // the watermark stays (an older frame must not slip in after it); the viewport waits for a state it can trust
      console.warn(`[sca edit] a preview state was dropped: ${parsed.error}`);
      this._invalidation += 1;
      this.update(this.held, null);
      return 'invalid';
    }
    if (parsed.value.serverInstanceId !== this.instance) return 'foreign';
    if (!isNewerOrSame(this.held, parsed.value)) return 'stale';
    if (this.held === null || gateIdentity(this.held) !== gateIdentity(parsed.value)) this._invalidation += 1;
    this.update(parsed.value, this.shown);
    return 'applied';
  }

  /** The viewport now shows the model of *state* (its bytes were loaded, or it was `unchanged` and already shown). */
  viewportApplied(state: PreviewState | null): void {
    if (state !== null && state === this.held) this.update(this.held, modelKeyOf(state));
  }

  /** The viewport dropped its model (another notebook is opening). */
  viewportCleared(): void {
    this._invalidation += 1;
    this.update(this.held, null);
  }

  /** The event stream opened or closed.  A closed stream closes the gate, and the viewport must be shown the
   * replayed model again: what changed while it was closed is unknown.  The announced instance is forgotten with the
   * stream: the next connection announces its own. */
  setConnected(open: boolean): void {
    if (open !== this.connected) this._invalidation += 1;
    this.connected = open;
    if (!open) this.instance = null;
    this.update(this.held, open ? this.shown : null, true);
  }

  /** The current connection's `hello` named its server instance (`null`: a server that does not say, whose states
   * are then all refused).  Only states of this instance are taken until the stream closes. */
  acceptInstance(instance: string | null): void {
    if (instance !== this.instance) this._invalidation += 1;
    this.instance = instance;
    this.update(this.held, this.shown, true);
  }

  /** The held state, if the viewport shows its model (whatever its binding); null otherwise.  What the viewport may
   * vouch for: the explode plan it plays and the session its frames name. */
  shownState(): PreviewState | null {
    const state = this.held;
    if (state === null || state.serverInstanceId !== this.instance || this.shown !== modelKeyOf(state)) return null;
    return this.review ?? state;
  }

  gate(): InspectionGate {
    const state = this.held;
    if (!this.connected) return { allowed: false, reason: 'disconnected' };
    if (state === null || state.serverInstanceId !== this.instance) return { allowed: false, reason: 'no-state' };
    if (state.publishStatus !== 'complete') return { allowed: false, reason: 'publish' };
    if (state.bindingStatus !== 'ready' || state.bindingId === null) return { allowed: false, reason: 'binding' };
    if (this.shown !== modelKeyOf(state)) return { allowed: false, reason: 'viewport' };
    return { allowed: true, state: this.review ?? state };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private update(held: PreviewState | null, shown: string | null, force = false): void {
    if (!force && held === this.held && shown === this.shown) return;
    if (this.review && (!shown || held?.bindingId !== this.held?.bindingId ||
        held?.planRevision!==this.held?.planRevision || held?.bindingStatus!=='ready')) this.review=null;
    this.held = held;
    this.shown = shown;
    for (const listener of [...this.listeners]) listener();
  }
}
