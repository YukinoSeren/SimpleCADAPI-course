// Plays an explode plan on the viewport (E-05): binds the published plan (lib/explode-steps.ts, E-01/E-02a) to the nodes
// on screen and writes their display matrices (renderer/display-matrices.ts, E-03) step by step.
//
// Every written pose is D = T(F d) B from the node's assembled matrix B and the session's absolute offset d for that
// moment (scene/explode-pose.ts); nothing is added frame to frame, so next, previous, reset and quick reversals end on
// the exact matrices of the step they name, and step 0 is B bit for bit.  A transition writes once per frame from the
// renderer's before-render hook, so the poses, the batches and every display-matrix listener change in the frame that
// draws them.  The player never handles a click: picks stay with the tool that owns them (M-03).

import type * as THREE from 'three';

import {
  bindExplodePlan,
  createExplodeSession,
  explodePhase,
  isCurrentExplodeRun,
  requestExplodeStep,
  sampleExplode,
  settleExplode,
  type ExplodeAction,
  type ExplodeMotion,
  type ExplodePhase,
  type ExplodeSession,
  type ResolvedExplodePlan,
} from '../lib/explode-steps';
import type { UnbatchReason } from '../lib/inspection-contracts';
import { displayMatrix, type Vec3Mm } from './explode-pose';
import type { FrameExplode } from './presented-frame';

/** What the player needs of the renderer (BRepRenderer implements it). */
export interface ExplodeHost {
  readonly sceneGeneration: number;
  getNodeAssembledMatrix(nodeId: string): THREE.Matrix4 | null;
  setNodeDisplayMatrices(matrices: ReadonlyMap<string, THREE.Matrix4>): void;
  setUnbatchNodes(reason: UnbatchReason, nodeIds: ReadonlySet<string>): void;
  clearUnbatchReason(reason: UnbatchReason): void;
  onBeforeRender(listener: () => void): () => void;
  invalidate(): void;
}

/** The plan to play and the model it was published for; `modelKey` changes with every model the viewport shows. */
export type ExplodeSource = { plan: ResolvedExplodePlan; modelKey: string };

export type ExplodeView =
  | { readonly status: 'none' }
  /** The plan names parts that are not on screen as it says (the plan stays unplayed; the model is shown assembled). */
  | { readonly status: 'unbound'; readonly planRevision: string; readonly error: string }
  | {
      readonly status: 'ready';
      readonly planRevision: string;
      readonly assemblyId: string;
      readonly target: number;
      readonly stepCount: number;
      readonly phase: ExplodePhase;
      /** The label and description of `target` (step 0 has none). */
      readonly label: string | null;
      readonly description: string | null;
      readonly blocked: boolean;
    };

const NONE: ExplodeView = Object.freeze({ status: 'none' });

export type ExplodePlayerOptions = {
  now?: () => number;
  motion?: () => ExplodeMotion;
};

/** A plan leaf's node: `node/<assembly>/<path>` (simplecadapi.scene.preview), drawn on screen. */
export function previewNodeIdOf(host: ExplodeHost, assemblyId: string) {
  return (path: readonly string[]): string | null => {
    const nodeId = `node/${assemblyId}/${path.join('/')}`;
    return host.getNodeAssembledMatrix(nodeId) ? nodeId : null;
  };
}

const DEFAULT_MOTION: ExplodeMotion = { durationMs: 450, reducedMotion: false };

type Bound = {
  key: string;
  host: ExplodeHost;
  /** The scene the plan was bound to: a replaced scene has new nodes, all assembled. */
  sceneGeneration: number;
  session: ExplodeSession;
  assembled: readonly THREE.Matrix4[];
  /** The session state last written to the renderer (what the frames draw). */
  applied: { target: number; settled: boolean };
};

export class ExplodePlayer {
  private readonly now: () => number;
  private readonly motion: () => ExplodeMotion;
  private bound: Bound | null = null;
  private unbound: { key: string; planRevision: string; error: string } | null = null;
  private blocked = false;
  private stopAnimation: (() => void) | null = null;
  private view: ExplodeView = NONE;
  private readonly listeners = new Set<() => void>();
  private disposed = false;

  private host: ExplodeHost | null;
  private source: ExplodeSource | null = null;

  constructor(host: ExplodeHost | null, options: ExplodePlayerOptions = {}) {
    this.host = host;
    this.now = options.now ?? (() => performance.now());
    this.motion = options.motion ?? (() => DEFAULT_MOTION);
  }

  /** Play on another renderer (null: none).  The parts of the previous one go back to the assembly; the current plan
   * is bound again, at step 0, to the new one's nodes. */
  attach(host: ExplodeHost | null): void {
    if (this.disposed || host === this.host) return;
    this.release();
    this.host = host;
    const source = this.source;
    this.source = null;
    this.setSource(source);
    this.refresh();
  }

  /** Play *source* (null: nothing to play).  The same plan revision for the same model and scene keeps the current
   * step; anything else puts every part back where the assembly has it, then binds the new plan at step 0. */
  setSource(source: ExplodeSource | null): void {
    if (this.disposed) return;
    this.source = source;
    const host = this.host;
    const key = source && host ? `${source.plan.planRevision}|${source.modelKey}|${host.sceneGeneration}` : null;
    if (key !== null && (this.bound?.key === key || this.unbound?.key === key)) return;
    this.release();
    if (source && host && key !== null) {
      const plan = source.plan;
      const binding = bindExplodePlan(plan, previewNodeIdOf(host, plan.assemblyId));
      if (binding.ok) {
        const assembled = binding.value.nodeIds.map((nodeId) => host.getNodeAssembledMatrix(nodeId)!);
        this.bound = {
          key,
          host,
          sceneGeneration: host.sceneGeneration,
          session: createExplodeSession(binding.value),
          assembled,
          applied: { target: 0, settled: true },
        };
        // the whole plan is drawn on its own from the start: no regrouping of batches while it moves
        host.setUnbatchNodes('explode', new Set(binding.value.nodeIds));
      } else {
        this.unbound = { key, planRevision: plan.planRevision, error: binding.error };
      }
    }
    this.refresh();
  }

  /** Another tool owns the viewport (placing, drawing, sketching): put the parts back and refuse steps until released. */
  setBlocked(blocked: boolean): void {
    if (this.disposed || blocked === this.blocked) return;
    this.blocked = blocked;
    if (blocked) this.request('reset', { instant: true });
    this.refresh();
  }

  /** Step: the target counts from the latest request, so quick clicks add up and a reversal turns where the parts are. */
  request(action: ExplodeAction, options: { instant?: boolean } = {}): void {
    const bound = this.current();
    if (this.disposed || !bound) return;
    if (this.blocked && action !== 'reset') return;
    const motion = options.instant ? { ...this.motion(), reducedMotion: true } : this.motion();
    let next = requestExplodeStep(bound.session, action, this.now(), motion);
    if (next === bound.session) {
      if (!options.instant || !next.run) return;
      // already heading there, but it must be there now: end the transition (a new run id stops its frames)
      next = Object.freeze({ ...next, runId: next.runId + 1, run: null });
    }
    bound.session = next;
    if (next.run) this.animate(bound, next.runId);
    else {
      this.stopAnimation?.();
      this.stopAnimation = null;
      this.write(bound, sampleExplode(next, this.now()).offsets, true);
    }
    this.refresh();
  }

  get state(): ExplodeView {
    return this.view;
  }

  /** The step the last written poses show (frames carry it); null when no plan is bound. */
  frameExplode(): FrameExplode | null {
    const bound = this.bound;
    if (!bound || bound.sceneGeneration !== bound.host.sceneGeneration) return null;
    return {
      planRevision: bound.session.binding.plan.planRevision,
      step: bound.applied.target,
      stepCount: bound.session.binding.stepCount,
      settled: bound.applied.settled,
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  dispose(): void {
    if (this.disposed) return;
    this.release();
    this.disposed = true;
    this.host = null;
    this.source = null;
    this.listeners.clear();
    this.view = NONE;
  }

  /** Follow the session from the renderer's before-render hook until it rests; an older run's hook stops itself. */
  private animate(bound: Bound, runId: number): void {
    this.stopAnimation?.();
    const stop = bound.host.onBeforeRender(() => {
      const bound = this.current();
      if (!bound || !isCurrentExplodeRun(bound.session, runId)) {
        stop();
        return;
      }
      const sample = sampleExplode(bound.session, this.now());
      this.write(bound, sample.offsets, sample.settled);
      if (sample.settled) {
        bound.session = settleExplode(bound.session, this.now());
        stop();
        if (this.stopAnimation === stop) this.stopAnimation = null;
        this.refresh();
      }
    });
    this.stopAnimation = stop;
    bound.host.invalidate();
  }

  private write(bound: Bound, offsets: readonly Vec3Mm[], settled: boolean): void {
    const matrices = new Map<string, THREE.Matrix4>();
    bound.session.binding.nodeIds.forEach((nodeId, i) => matrices.set(nodeId, displayMatrix(bound.assembled[i], offsets[i])));
    bound.host.setNodeDisplayMatrices(matrices);
    bound.applied = { target: bound.session.target, settled };
  }

  /** The bound plan, if its scene is still the one on screen; a plan of a replaced scene is dropped without writing
   * anything (the new scene's nodes are assembled, and the page binds its plan again). */
  private current(): Bound | null {
    const bound = this.bound;
    if (!bound || bound.sceneGeneration === bound.host.sceneGeneration) return bound;
    this.stopAnimation?.();
    this.stopAnimation = null;
    this.bound = null;
    bound.host.clearUnbatchReason('explode');
    this.refresh();
    return null;
  }

  /** Back to the assembled pose and no plan (the scene may already have been replaced: then nothing is on screen to move). */
  private release(): void {
    this.stopAnimation?.();
    this.stopAnimation = null;
    const bound = this.bound;
    this.bound = null;
    this.unbound = null;
    if (!bound) return;
    if (bound.sceneGeneration !== bound.host.sceneGeneration) {
      bound.host.clearUnbatchReason('explode');
      return;
    }
    const assembled = new Map<string, THREE.Matrix4>();
    bound.session.binding.nodeIds.forEach((nodeId, i) => assembled.set(nodeId, bound.assembled[i]));
    bound.host.setNodeDisplayMatrices(assembled);
    bound.host.clearUnbatchReason('explode');
  }

  private refresh(): void {
    const bound = this.bound;
    let view: ExplodeView;
    if (bound) {
      const { session } = bound;
      const step = session.target === 0 ? null : session.binding.plan.steps[session.target - 1];
      view = Object.freeze({
        status: 'ready',
        planRevision: session.binding.plan.planRevision,
        assemblyId: session.binding.plan.assemblyId,
        target: session.target,
        stepCount: session.binding.stepCount,
        phase: explodePhase(session, this.now()),
        label: step?.label ?? null,
        description: step?.description ?? null,
        blocked: this.blocked,
      });
    } else if (this.unbound) {
      view = Object.freeze({ status: 'unbound', planRevision: this.unbound.planRevision, error: this.unbound.error });
    } else {
      view = NONE;
    }
    if (sameView(view, this.view)) return;
    this.view = view;
    for (const listener of [...this.listeners]) listener();
  }
}

function sameView(a: ExplodeView, b: ExplodeView): boolean {
  if (a.status !== b.status) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  return Object.keys(left).every((key) => left[key] === right[key]);
}
