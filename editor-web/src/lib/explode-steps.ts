/** Step-by-step explode: the expanded plan the editor server publishes, and the pure step session that animates it.
 *
 * The server (src/simplecadapi/editor/explode_steps.py) validates `<stem>.explode.json` against the assembly and
 * expands it: for every step, the absolute display offset (root CAD axes, mm) of every leaf the plan moves.  Step 0 is
 * the assembled pose (all offsets zero).  The viewer checks that table again here, binds its leaf paths to drawn
 * nodes, and steps through it.
 *
 * The session never adds frame-to-frame deltas: a frame is `from + (to - from) * ease(t)` between two absolute
 * offset sets, a reversal starts from the offsets sampled at that moment, and a settled session returns the plan's
 * own offsets.  So any sequence of next / previous / reset ends exactly on the step it names. */

import type { Vec3Mm } from '../scene/explode-pose';

export const RESOLVED_EXPLODE_FORMAT = 'simplecadapi.explode.resolved';
export const RESOLVED_EXPLODE_VERSION = 1;

/** The same bounds the server applies (explode_steps.py). */
export const EXPLODE_LIMITS = {
  maxSteps: 100,
  maxPathDepth: 16,
  maxSegmentBytes: 128,
  maxIdBytes: 128,
  maxLabelChars: 200,
  maxDescriptionChars: 2000,
  maxAffectedLeaves: 10_000,
  maxStepLeafOutputs: 200_000,
  maxTranslationMm: 1e6,
} as const;

export type ResolvedExplodeStep = {
  id: string;
  label: string;
  description?: string;
  /** One offset per plan leaf, same order as `ResolvedExplodePlan.leaves`. */
  offsetsMm: readonly Vec3Mm[];
};

export type ResolvedExplodePlan = {
  assemblyId: string;
  planRevision: string;
  /** Component paths below the assembly root. */
  leaves: readonly (readonly string[])[];
  steps: readonly ResolvedExplodeStep[];
};

export type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

const utf8 = new TextEncoder();
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): string | null {
  for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) return `unknown field ${JSON.stringify(key)}`;
  for (const key of required) if (!(key in value)) return `missing field ${JSON.stringify(key)}`;
  return null;
}

const codePoints = (value: string) => [...value].length;
const shortId = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value.length > 0 && utf8.encode(value).length <= limit;

function readOffset(value: unknown): Vec3Mm | null {
  if (!Array.isArray(value) || value.length !== 3) return null;
  if (!value.every((c) => typeof c === 'number' && Number.isFinite(c))) return null;
  const [x, y, z] = value as number[];
  if (Math.hypot(x, y, z) > EXPLODE_LIMITS.maxTranslationMm) return null;
  return Object.freeze([x + 0, y + 0, z + 0] as const); // -0 -> 0
}

/** Check a published plan in full; nothing partial is ever returned. */
export function parseResolvedPlan(value: unknown): Checked<ResolvedExplodePlan> {
  if (!isObject(value)) return fail('the explode plan is not an object');
  const keys = exactKeys(value, ['format', 'version', 'assemblyId', 'planRevision', 'leaves', 'steps']);
  if (keys) return fail(`the explode plan has an ${keys}`);
  if (value.format !== RESOLVED_EXPLODE_FORMAT) return fail(`format must be ${RESOLVED_EXPLODE_FORMAT}`);
  if (value.version !== RESOLVED_EXPLODE_VERSION) return fail(`version ${String(value.version)} is not supported`);
  if (!shortId(value.assemblyId, EXPLODE_LIMITS.maxIdBytes)) return fail('assemblyId must be a non-empty string');
  if (typeof value.planRevision !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(value.planRevision)) return fail('planRevision must be a sha256 digest');

  const rawLeaves = value.leaves;
  if (!Array.isArray(rawLeaves) || rawLeaves.length === 0) return fail('leaves must be a non-empty array');
  if (rawLeaves.length > EXPLODE_LIMITS.maxAffectedLeaves) return fail(`a plan moves at most ${EXPLODE_LIMITS.maxAffectedLeaves} parts`);
  const seen = new Set<string>();
  const leaves: (readonly string[])[] = [];
  for (const leaf of rawLeaves) {
    if (!Array.isArray(leaf) || leaf.length === 0 || leaf.length > EXPLODE_LIMITS.maxPathDepth) return fail('a leaf path must have 1 to 16 segments');
    if (!leaf.every((segment) => shortId(segment, EXPLODE_LIMITS.maxSegmentBytes))) return fail('a leaf path segment must be a non-empty string of at most 128 bytes');
    const key = JSON.stringify(leaf);
    if (seen.has(key)) return fail(`leaf ${leaf.join('/')} is listed twice`);
    seen.add(key);
    leaves.push(Object.freeze([...leaf] as string[]));
  }

  const rawSteps = value.steps;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return fail('steps must be a non-empty array');
  if (rawSteps.length > EXPLODE_LIMITS.maxSteps) return fail(`a plan has at most ${EXPLODE_LIMITS.maxSteps} steps`);
  if (rawSteps.length * leaves.length > EXPLODE_LIMITS.maxStepLeafOutputs) return fail('the plan has too many step offsets');
  const ids = new Set<string>();
  const steps: ResolvedExplodeStep[] = [];
  for (const [index, raw] of rawSteps.entries()) {
    const where = `step ${index + 1}`;
    if (!isObject(raw)) return fail(`${where} is not an object`);
    const stepKeys = exactKeys(raw, ['id', 'label', 'offsetsMm'], ['description']);
    if (stepKeys) return fail(`${where} has an ${stepKeys}`);
    if (!shortId(raw.id, EXPLODE_LIMITS.maxIdBytes)) return fail(`${where}: id must be a non-empty string`);
    if (ids.has(raw.id)) return fail(`${where}: step id ${JSON.stringify(raw.id)} is used twice`);
    ids.add(raw.id);
    // the server already refused blank labels; counting code points (as Python does) keeps every plan it accepts
    if (typeof raw.label !== 'string' || !raw.label || codePoints(raw.label) > EXPLODE_LIMITS.maxLabelChars) return fail(`${where}: label must be a non-empty string`);
    if ('description' in raw && (typeof raw.description !== 'string' || codePoints(raw.description) > EXPLODE_LIMITS.maxDescriptionChars)) return fail(`${where}: description must be a string`);
    if (!Array.isArray(raw.offsetsMm) || raw.offsetsMm.length !== leaves.length) return fail(`${where}: offsetsMm must have one offset per leaf`);
    const offsetsMm: Vec3Mm[] = [];
    for (const offset of raw.offsetsMm) {
      const checked = readOffset(offset);
      if (!checked) return fail(`${where}: an offset is not three finite numbers within ${EXPLODE_LIMITS.maxTranslationMm} mm`);
      offsetsMm.push(checked);
    }
    steps.push(Object.freeze({
      id: raw.id,
      label: raw.label,
      ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
      offsetsMm: Object.freeze(offsetsMm),
    }));
  }
  return { ok: true, value: Object.freeze({ assemblyId: value.assemblyId, planRevision: value.planRevision, leaves: Object.freeze(leaves), steps: Object.freeze(steps) }) };
}

/** A plan bound to the drawn nodes of the current model. */
export type ExplodeBinding = {
  readonly plan: ResolvedExplodePlan;
  /** The node of each plan leaf, same order as `plan.leaves`. */
  readonly nodeIds: readonly string[];
  readonly stepCount: number;
};

/** Bind every plan leaf to a drawn node; a leaf with no node, or two leaves on one node, rejects the whole plan. */
export function bindExplodePlan(plan: ResolvedExplodePlan, nodeIdOf: (path: readonly string[]) => string | null): Checked<ExplodeBinding> {
  const nodeIds: string[] = [];
  const used = new Set<string>();
  for (const leaf of plan.leaves) {
    const nodeId = nodeIdOf(leaf);
    if (nodeId === null) return fail(`no drawn part has path ${leaf.join('/')}`);
    if (used.has(nodeId)) return fail(`two plan leaves are drawn as node ${nodeId}`);
    used.add(nodeId);
    nodeIds.push(nodeId);
  }
  return { ok: true, value: Object.freeze({ plan, nodeIds: Object.freeze(nodeIds), stepCount: plan.steps.length }) };
}

const ZERO: Vec3Mm = Object.freeze([0, 0, 0] as const);

/** The plan's own offsets after `step` steps (0 = assembled).  Exact values, not interpolated. */
export function offsetsAtStep(binding: ExplodeBinding, step: number): readonly Vec3Mm[] {
  if (!Number.isInteger(step) || step < 0 || step > binding.stepCount) throw new RangeError(`step ${step} is outside 0..${binding.stepCount}`);
  return step === 0 ? binding.nodeIds.map(() => ZERO) : binding.plan.steps[step - 1].offsetsMm;
}

// -- the step session ------------------------------------------------------------------

export type ExplodeAction = 'next' | 'previous' | 'reset' | { goto: number };
export type ExplodeMotion = { durationMs: number; reducedMotion: boolean };

export type ExplodeRun = {
  readonly from: readonly Vec3Mm[];
  readonly startMs: number;
  readonly durationMs: number;
};

export type ExplodeSession = {
  readonly binding: ExplodeBinding;
  /** The step the session is at or moving to: the latest request, so quick clicks count from it. */
  readonly target: number;
  /** Changes with every accepted request; a frame scheduled for an older run must not write. */
  readonly runId: number;
  /** The transition in progress, or null when the parts rest on `target`. */
  readonly run: ExplodeRun | null;
};

export type ExplodePhase = 'assembled' | 'transition' | 'exploded';

export function createExplodeSession(binding: ExplodeBinding): ExplodeSession {
  return Object.freeze({ binding, target: 0, runId: 0, run: null });
}

function targetOf(session: ExplodeSession, action: ExplodeAction): number {
  const last = session.binding.stepCount;
  if (action === 'next') return Math.min(session.target + 1, last);
  if (action === 'previous') return Math.max(session.target - 1, 0);
  if (action === 'reset') return 0;
  if (!Number.isInteger(action.goto)) throw new RangeError(`step ${action.goto} is not an integer`);
  return Math.min(Math.max(action.goto, 0), last);
}

/** Smoothstep: starts and ends at rest. */
const ease = (t: number) => t * t * (3 - 2 * t);

/** The offsets shown at `nowMs`, and whether the session rests on its target. */
export function sampleExplode(session: ExplodeSession, nowMs: number): { offsets: readonly Vec3Mm[]; settled: boolean } {
  const to = offsetsAtStep(session.binding, session.target);
  const run = session.run;
  if (!run) return { offsets: to, settled: true };
  const t = (nowMs - run.startMs) / run.durationMs;
  if (!(t < 1)) return { offsets: to, settled: true };
  if (!(t > 0)) return { offsets: run.from, settled: false };
  const k = ease(t);
  return {
    offsets: to.map((end, i) => {
      const start = run.from[i];
      return [start[0] + (end[0] - start[0]) * k, start[1] + (end[1] - start[1]) * k, start[2] + (end[2] - start[2]) * k] as const;
    }),
    settled: false,
  };
}

/** Apply a step request.  The same session comes back when it changes nothing (already there, or at an end). */
export function requestExplodeStep(session: ExplodeSession, action: ExplodeAction, nowMs: number, motion: ExplodeMotion): ExplodeSession {
  const target = targetOf(session, action);
  if (target === session.target) return session;
  const instant = motion.reducedMotion || !(motion.durationMs > 0);
  return Object.freeze({
    binding: session.binding,
    target,
    runId: session.runId + 1,
    run: instant ? null : Object.freeze({ from: sampleExplode(session, nowMs).offsets, startMs: nowMs, durationMs: motion.durationMs }),
  });
}

/** Drop a finished run so the session rests on its target (the run id stays: nothing new was asked). */
export function settleExplode(session: ExplodeSession, nowMs: number): ExplodeSession {
  if (!session.run || !sampleExplode(session, nowMs).settled) return session;
  return Object.freeze({ ...session, run: null });
}

export function explodePhase(session: ExplodeSession, nowMs: number): ExplodePhase {
  if (!sampleExplode(session, nowMs).settled) return 'transition';
  return session.target === 0 ? 'assembled' : 'exploded';
}

/** Whether a frame scheduled for `runId` still belongs to the session. */
export const isCurrentExplodeRun = (session: ExplodeSession, runId: number) => session.runId === runId;
