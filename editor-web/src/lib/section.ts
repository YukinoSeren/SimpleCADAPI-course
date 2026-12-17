// Section contour query state machine, request identity, debounce and response validation (S-03).
//
// Responsibilities:
// - Maintain the client-side section contour lifecycle independently of HTTP transport (transport
//   is injected so S-03 can be tested with fixed/deferred fixtures and formal HTTP wires in later).
// - Enforce strict ordering on settlement:
//   1. Check local staleness/abort FIRST without inspecting the payload (prevents late/corrupt
//      stale replies from overwriting active state or raising false protocol errors).
//   2. Validate payload shape against `inspection-http-1` (`isInspectionPayload`).
//   3. Verify echoed identity via `inspectionReplyMatches`.
// - Keep `plane_revision` owned by S-03 based on local CAD SSOT `(nodeId, origin_mm, normal)`,
//   ignoring display-matrix-only pose changes (explode/reset) so pose animation issues 0 queries.
// - Keep `request_id` strictly monotonic across the page lifetime (never reset across sessions).
// - Track binding changes by `(server_instance_id, activation_epoch, kernel_epoch, binding_id)`
//   rather than `sceneGeneration` so LOD/theme/preview-to-preview reloads under the same binding
//   do not spuriously re-query.

import {
  inspectionReplyMatches,
  isInspectionPayload,
  type InspectionErrorCode,
  type SectionContour,
  type SectionReply,
  type SectionRequest,
  type SectionStatus,
} from './inspection-contracts';
import type { PreviewState } from './preview-state';

export type CadVec3Mm = readonly [number, number, number];

/** Distinguishes formal HTTP adapter queries from injected test/fixture transports (consumed by IA-06). */
export type SectionQuerySource = 'formal' | 'injected';

/** Binding and session identity required by `inspection-http-1` formal section queries. */
export type SectionBindingIdentity = {
  readonly server_instance_id: string;
  readonly activation_epoch: number;
  readonly kernel_epoch: number;
  readonly binding_id: string;
};

/** Target instance identity (renderer node id + E-02c occurrence key). */
export type SectionTarget = {
  readonly nodeId: string;
  readonly occurrence_key: string;
};

/** Part-local CAD section plane in millimetres (unit normal points toward the retained half-space). */
export type SectionPlaneLocal = {
  readonly origin_mm: CadVec3Mm;
  readonly normal: CadVec3Mm;
};

/** Optional curve sampling parameters forwarded on `SectionRequest`. */
export type SectionSamplingOptions = {
  readonly samples_per_edge?: number;
  readonly max_chord_error_mm?: number;
};

/** Read-only structural subset of S-02 `SectionClipState` (avoids importing `three/webgpu` into `lib/`). */
export type SectionClipSnapshotLike = {
  readonly nodeId: string;
  readonly localOriginMm: CadVec3Mm;
  readonly localNormal: CadVec3Mm;
};

/** Injectable section query transport. Formal HTTP wiring injects `POST /api/section/contours` later. */
export type SectionQueryTransport = (
  request: SectionRequest,
  signal: AbortSignal,
) => Promise<unknown>;

export type SectionFailureStatus = Exclude<SectionStatus, 'ready' | 'empty'>;

export type SectionContourPhase =
  | 'closed'
  | 'idle'
  | 'dragging'
  | 'debouncing'
  | 'pending'
  | 'ready'
  | 'empty'
  | SectionFailureStatus
  | 'query_error'
  | 'protocol_error';

export type SectionErrorCode = InspectionErrorCode | SectionFailureStatus | 'protocol_error';

/** Immutable snapshot of the section contour controller state. */
export type SectionContourState = {
  readonly active: boolean;
  readonly phase: SectionContourPhase;
  readonly source: SectionQuerySource;
  readonly binding: SectionBindingIdentity | null;
  readonly target: SectionTarget | null;
  readonly section_session_id: string | null;
  readonly plane: SectionPlaneLocal | null;
  readonly plane_revision: number;
  /** Request id of the active pending or settled query, or null when no query applies. */
  readonly request_id: number | null;
  /**
   * Non-null only when `cancelDrag()` re-associated the previous committed record onto a newer
   * `plane_revision`, recording the original `plane_revision` that produced `request_id` so IA-06
   * can distinguish snapshot reuse from a freshly settled reply.
   */
  readonly reused_from_plane_revision: number | null;
  /** Validated `section_status` for classified replies (`ready`, `empty`, or failure statuses). */
  readonly section_status: SectionStatus | null;
  readonly contours: readonly SectionContour[];
  readonly area_valid: boolean;
  readonly material_area: number | null;
  readonly raw_edge_count: number | null;
  readonly raw_vertex_count: number | null;
  readonly error_code: SectionErrorCode | null;
  readonly message: string | null;
  /** Monotonic state transition counter. */
  readonly state_version: number;
};

export type SectionControllerOptions = {
  transport: SectionQueryTransport;
  /** Defaults to `'injected'`; formal HTTP adapter passes `'formal'`. */
  source?: SectionQuerySource;
  /** Default debounce delay (ms) for wheel/key nudges via `scheduleCommit`. Defaults to 120 ms. */
  debounceMs?: number;
  /** Optional initial binding identity. */
  binding?: SectionBindingIdentity | null;
  /** Optional custom session id prefix (defaults to `'section'`). */
  sessionPrefix?: string;
};

export type OpenSectionOptions = {
  readonly target: SectionTarget;
  readonly plane: SectionPlaneLocal;
  readonly sampling?: SectionSamplingOptions;
  /** When true, immediately issue a section query after opening. Defaults to false. */
  readonly commit?: boolean;
};

export type CancelDragOptions = {
  /** Force a fresh query instead of re-associating the cached validated snapshot. */
  readonly requery?: boolean;
};

const NORMAL_EPSILON = 1e-12;
const DEFAULT_DEBOUNCE_MS = 120;
const EMPTY_CONTOURS: readonly SectionContour[] = Object.freeze([]);

// Monotonic across the entire page lifetime: never reset across sessions, targets or model switches.
let globalRequestCounter = 0;
let globalSessionCounter = 0;

function allocateRequestId(): number {
  globalRequestCounter += 1;
  return globalRequestCounter;
}

function allocateSessionId(prefix: string): string {
  globalSessionCounter += 1;
  return `${prefix}-${globalSessionCounter}`;
}

function freezeVec3(v: CadVec3Mm): CadVec3Mm {
  return Object.freeze([v[0], v[1], v[2]] as const);
}

function freezeBinding(binding: SectionBindingIdentity): SectionBindingIdentity {
  return Object.freeze({
    server_instance_id: binding.server_instance_id,
    activation_epoch: binding.activation_epoch,
    kernel_epoch: binding.kernel_epoch,
    binding_id: binding.binding_id,
  });
}

function freezeTarget(target: SectionTarget): SectionTarget {
  return Object.freeze({
    nodeId: target.nodeId,
    occurrence_key: target.occurrence_key,
  });
}

function freezeContours(contours: readonly SectionContour[]): readonly SectionContour[] {
  if (contours.length === 0) return EMPTY_CONTOURS;
  return Object.freeze(
    contours.map((contour) => {
      const samples = Object.freeze(contour.samples_3d.map(freezeVec3));
      if (contour.closed) {
        return Object.freeze({
          index: contour.index,
          closed: true as const,
          ...(contour.role !== undefined ? { role: contour.role } : {}),
          area: contour.area,
          samples_3d: samples,
        });
      }
      return Object.freeze({
        index: contour.index,
        closed: false as const,
        area: null,
        samples_3d: samples,
      });
    }),
  );
}

/** Validate finite coordinates and normalize `normal` to unit length. */
export function normalizeSectionPlane(plane: SectionPlaneLocal): SectionPlaneLocal {
  const { origin_mm: o, normal: n } = plane;
  if (o.length !== 3 || !o.every(Number.isFinite)) {
    throw new Error('section plane origin_mm must contain three finite numbers');
  }
  if (n.length !== 3 || !n.every(Number.isFinite)) {
    throw new Error('section plane normal must contain three finite numbers');
  }
  const len = Math.hypot(n[0], n[1], n[2]);
  if (!Number.isFinite(len) || len <= NORMAL_EPSILON) {
    throw new Error('section plane normal must be a non-zero finite vector');
  }
  return Object.freeze({
    origin_mm: freezeVec3(o),
    normal: Object.freeze([n[0] / len, n[1] / len, n[2] / len] as const),
  });
}

function sameVec3(a: CadVec3Mm, b: CadVec3Mm, tolerance = 0): boolean {
  if (tolerance <= 0) {
    return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
  }
  return (
    Math.abs(a[0] - b[0]) <= tolerance &&
    Math.abs(a[1] - b[1]) <= tolerance &&
    Math.abs(a[2] - b[2]) <= tolerance
  );
}

/** Whether two normalized local planes match (used to ignore pose-only updates from S-02). */
export function sameLocalSectionPlane(
  a: SectionPlaneLocal | null,
  b: SectionPlaneLocal | null,
  tolerance = 0,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return sameVec3(a.origin_mm, b.origin_mm, tolerance) && sameVec3(a.normal, b.normal, tolerance);
}

/** Whether two binding identities refer to the same queryable server session and binding. */
export function sameBindingIdentity(
  a: SectionBindingIdentity | null,
  b: SectionBindingIdentity | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.server_instance_id === b.server_instance_id &&
    a.activation_epoch === b.activation_epoch &&
    a.kernel_epoch === b.kernel_epoch &&
    a.binding_id === b.binding_id
  );
}

/** Whether two section targets refer to the same node and occurrence key. */
export function sameSectionTarget(a: SectionTarget | null, b: SectionTarget | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.nodeId === b.nodeId && a.occurrence_key === b.occurrence_key;
}

/**
 * Extract a queryable `SectionBindingIdentity` from an E-02a `PreviewState`.
 * Returns `null` unless the publish is complete and the binding is confirmed `ready`.
 */
export function bindingIdentityFromPreviewState(
  state: PreviewState | null,
): SectionBindingIdentity | null {
  if (!state) return null;
  if (state.publishStatus !== 'complete' || state.bindingStatus !== 'ready' || !state.bindingId) {
    return null;
  }
  return freezeBinding({
    server_instance_id: state.serverInstanceId,
    activation_epoch: state.activationEpoch,
    kernel_epoch: state.kernelEpoch,
    binding_id: state.bindingId,
  });
}

type InFlightQuery = {
  readonly request: SectionRequest;
  readonly controller: AbortController;
};

type LastCommitOutcome =
  | {
      readonly kind: 'validated';
      readonly phase: 'ready' | 'empty';
      readonly section_status: 'ready' | 'empty';
      readonly contours: readonly SectionContour[];
      readonly area_valid: boolean;
      readonly material_area: number | null;
      readonly raw_edge_count: number;
      readonly raw_vertex_count: number;
    }
  | {
      readonly kind: 'failed';
      readonly phase: SectionFailureStatus | 'query_error' | 'protocol_error';
      readonly section_status: SectionFailureStatus | null;
      readonly raw_edge_count: number | null;
      readonly raw_vertex_count: number | null;
      readonly error_code: SectionErrorCode;
      readonly message: string;
    };

type LastCommitRecord = {
  readonly binding: SectionBindingIdentity;
  readonly target: SectionTarget;
  readonly section_session_id: string;
  readonly plane: SectionPlaneLocal;
  readonly sampling: SectionSamplingOptions | undefined;
  readonly plane_revision: number;
  readonly request_id: number | null;
  outcome: LastCommitOutcome | null;
};

/**
 * Client-side controller for exact section contour queries, drag invalidation, debounce,
 * request identity association and strict `inspection-http-1` response validation.
 */
export class SectionContourController {
  private readonly transport: SectionQueryTransport;
  private readonly source: SectionQuerySource;
  private readonly debounceMs: number;
  private readonly sessionPrefix: string;
  private readonly listeners = new Set<(state: SectionContourState) => void>();

  private binding: SectionBindingIdentity | null;
  private sampling: SectionSamplingOptions | undefined;
  private state: SectionContourState;
  private inFlight: InFlightQuery | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastCommit: LastCommitRecord | null = null;
  private disposed = false;

  constructor(options: SectionControllerOptions) {
    this.transport = options.transport;
    this.source = options.source ?? 'injected';
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.sessionPrefix = options.sessionPrefix ?? 'section';
    this.binding = options.binding ? freezeBinding(options.binding) : null;
    this.state = Object.freeze({
      active: false,
      phase: 'closed',
      source: this.source,
      binding: this.binding,
      target: null,
      section_session_id: null,
      plane: null,
      plane_revision: 0,
      request_id: null,
      reused_from_plane_revision: null,
      section_status: null,
      contours: EMPTY_CONTOURS,
      area_valid: false,
      material_area: null,
      raw_edge_count: null,
      raw_vertex_count: null,
      error_code: null,
      message: null,
      state_version: 0,
    });
  }

  getState(): SectionContourState {
    return this.state;
  }

  subscribe(listener: (state: SectionContourState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Update the active model binding identity (from E-02a/E-02c).
   *
   * Same binding identity (e.g. LOD swap, theme switch, preview->preview under the same binding)
   * is a no-op so existing contours remain valid and no redundant query is issued.
   * Any change in `server_instance_id`, `activation_epoch`, `kernel_epoch`, or `binding_id`
   * immediately retires pending timers, in-flight requests, cached snapshots and contours.
   */
  setBinding(next: SectionBindingIdentity | null): SectionContourState {
    if (this.disposed) return this.state;
    const normalized = next ? freezeBinding(next) : null;
    if (sameBindingIdentity(this.binding, normalized)) {
      return this.state;
    }
    this.binding = normalized;
    this.cancelPendingWork();
    this.lastCommit = null;

    if (!this.state.active) {
      return this.transition({ binding: this.binding });
    }

    const nextSessionId = this.binding ? allocateSessionId(this.sessionPrefix) : null;
    return this.transition({
      phase: 'idle',
      binding: this.binding,
      section_session_id: nextSessionId,
      plane_revision: this.state.plane_revision + 1,
      request_id: null,
      reused_from_plane_revision: null,
      section_status: null,
      contours: EMPTY_CONTOURS,
      area_valid: false,
      material_area: null,
      raw_edge_count: null,
      raw_vertex_count: null,
      error_code: null,
      message: null,
    });
  }

  /**
   * Open sectioning for a target and local plane, or switch to a new target.
   * Always allocates a fresh `section_session_id`, retires previous pending work and clears contours.
   */
  open(options: OpenSectionOptions): SectionContourState {
    if (this.disposed) return this.state;
    const plane = normalizeSectionPlane(options.plane);
    const target = freezeTarget(options.target);
    this.sampling = options.sampling ? Object.freeze({ ...options.sampling }) : undefined;
    this.cancelPendingWork();
    this.lastCommit = null;

    const sessionId = allocateSessionId(this.sessionPrefix);
    this.transition({
      active: true,
      phase: 'idle',
      binding: this.binding,
      target,
      section_session_id: sessionId,
      plane,
      plane_revision: this.state.plane_revision + 1,
      request_id: null,
      reused_from_plane_revision: null,
      section_status: null,
      contours: EMPTY_CONTOURS,
      area_valid: false,
      material_area: null,
      raw_edge_count: null,
      raw_vertex_count: null,
      error_code: null,
      message: null,
    });

    if (options.commit) {
      void this.dispatchCommit(plane, this.sampling, false);
    }
    return this.state;
  }

  /**
   * Switch target part while sectioning is active.
   * Allocates a new `section_session_id`, bumps `plane_revision`, and retires all prior queries/contours.
   */
  setTarget(
    target: SectionTarget,
    plane: SectionPlaneLocal,
    options?: { readonly sampling?: SectionSamplingOptions; readonly commit?: boolean },
  ): SectionContourState {
    return this.open({
      target,
      plane,
      sampling: options?.sampling ?? this.sampling,
      commit: options?.commit ?? false,
    });
  }

  /**
   * Enter or continue an interactive plane drag (`done = false`).
   * Immediately advances `plane_revision`, aborts in-flight requests, clears pending debounce
   * timers and removes stale contours WITHOUT issuing a query.
   */
  updateDrag(plane: SectionPlaneLocal): SectionContourState {
    if (this.disposed || !this.state.active || !this.state.target) return this.state;
    const normalized = normalizeSectionPlane(plane);
    this.cancelPendingWork();
    return this.transition({
      phase: 'dragging',
      plane: normalized,
      plane_revision: this.state.plane_revision + 1,
      request_id: null,
      reused_from_plane_revision: null,
      section_status: null,
      contours: EMPTY_CONTOURS,
      area_valid: false,
      material_area: null,
      raw_edge_count: null,
      raw_vertex_count: null,
      error_code: null,
      message: null,
    });
  }

  /**
   * Cancel an in-progress drag (e.g. Esc, blur, pointercancel) per 03 §10.2 item 09.
   *
   * Always restores to the LAST committed plane (never an earlier plane whose validated snapshot
   * was superseded by a newer pending or failed commit) and advances `plane_revision`:
   * - If the last commit still matches the active binding/target/session AND settled as a
   *   validated `ready`/`empty` snapshot (and `requery` is not set), re-associates that snapshot
   *   with `reused_from_plane_revision` set to the original commit's `plane_revision`.
   * - If the last commit settled with a failure status/error (and `requery` is not set), restores
   *   that plane and its failure state without falling back to an older `ready` contour.
   * - If the last commit was still debouncing/pending (unsettled) or `requery` is set, issues a fresh
   *   query for the last committed plane under a new `plane_revision` and `request_id`.
   */
  cancelDrag(options?: CancelDragOptions): SectionContourState {
    if (this.disposed || !this.state.active || !this.state.target) return this.state;
    this.cancelPendingWork();

    const record = this.lastCommit;
    const sameContext =
      record !== null &&
      sameBindingIdentity(record.binding, this.binding) &&
      sameSectionTarget(record.target, this.state.target) &&
      record.section_session_id === this.state.section_session_id;

    if (sameContext) {
      if (record.outcome !== null && !options?.requery) {
        if (record.outcome.kind === 'validated') {
          return this.transition({
            phase: record.outcome.phase,
            plane: record.plane,
            plane_revision: this.state.plane_revision + 1,
            request_id: record.request_id,
            reused_from_plane_revision: record.plane_revision,
            section_status: record.outcome.section_status,
            contours: record.outcome.contours,
            area_valid: record.outcome.area_valid,
            material_area: record.outcome.material_area,
            raw_edge_count: record.outcome.raw_edge_count,
            raw_vertex_count: record.outcome.raw_vertex_count,
            error_code: null,
            message: null,
          });
        }
        return this.transition({
          phase: record.outcome.phase,
          plane: record.plane,
          plane_revision: this.state.plane_revision + 1,
          request_id: record.request_id,
          reused_from_plane_revision: record.plane_revision,
          section_status: record.outcome.section_status,
          contours: EMPTY_CONTOURS,
          area_valid: false,
          material_area: null,
          raw_edge_count: record.outcome.raw_edge_count,
          raw_vertex_count: record.outcome.raw_vertex_count,
          error_code: record.outcome.error_code,
          message: record.outcome.message,
        });
      }

      // Unsettled last commit (or explicit requery): issue a fresh query for the last committed plane.
      void this.dispatchCommit(record.plane, record.sampling, true);
      return this.state;
    }

    return this.transition({
      phase: 'idle',
      plane_revision: this.state.plane_revision + 1,
      request_id: null,
      reused_from_plane_revision: null,
      section_status: null,
      contours: EMPTY_CONTOURS,
      area_valid: false,
      material_area: null,
      raw_edge_count: null,
      raw_vertex_count: null,
      error_code: null,
      message: null,
    });
  }

  /**
   * Schedule a debounced commit (for wheel / keyboard nudges).
   * Immediately retires prior contours, timers and in-flight requests, advances `plane_revision`,
   * and issues one query after `debounceMs` unless superseded or cancelled before firing.
   */
  scheduleCommit(
    plane?: SectionPlaneLocal,
    options?: { readonly debounceMs?: number; readonly sampling?: SectionSamplingOptions },
  ): SectionContourState {
    if (this.disposed || !this.state.active || !this.state.target) return this.state;
    const nextPlane = plane ? normalizeSectionPlane(plane) : this.state.plane;
    if (!nextPlane) return this.state;
    if (options?.sampling !== undefined) {
      this.sampling = Object.freeze({ ...options.sampling });
    }

    this.cancelPendingWork();
    const nextRevision = this.state.plane_revision + 1;
    const sessionId = this.binding
      ? (this.state.section_session_id ?? allocateSessionId(this.sessionPrefix))
      : this.state.section_session_id;
    if (this.binding && sessionId !== null) {
      // Wheel/key nudges count as committed planes immediately on entering `debouncing`: record
      // `lastCommit` with `outcome: null` so `cancelDrag()` during the 120 ms window re-queries
      // this plane instead of falling back to an older `ready` contour.
      this.lastCommit = {
        binding: this.binding,
        target: this.state.target,
        section_session_id: sessionId,
        plane: nextPlane,
        sampling: this.sampling,
        plane_revision: nextRevision,
        request_id: null,
        outcome: null,
      };
    } else {
      this.lastCommit = null;
    }
    this.transition({
      phase: 'debouncing',
      section_session_id: sessionId,
      plane: nextPlane,
      plane_revision: nextRevision,
      request_id: null,
      reused_from_plane_revision: null,
      section_status: null,
      contours: EMPTY_CONTOURS,
      area_valid: false,
      material_area: null,
      raw_edge_count: null,
      raw_vertex_count: null,
      error_code: null,
      message: null,
    });

    const delay = Math.max(0, options?.debounceMs ?? this.debounceMs);
    const scheduledSessionId = this.state.section_session_id;
    const scheduledRevision = this.state.plane_revision;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (
        this.disposed ||
        !this.state.active ||
        this.state.section_session_id !== scheduledSessionId ||
        this.state.plane_revision !== scheduledRevision
      ) {
        return;
      }
      void this.dispatchCommit(nextPlane, this.sampling, false);
    }, delay);

    return this.state;
  }

  /**
   * Commit the current or provided local plane and issue an exact section contour query.
   * Always bumps `plane_revision` and allocates a new page-monotonic `request_id` so late replies
   * from earlier rounds—even for the exact same numerical plane—cannot overwrite this commit.
   */
  commit(
    plane?: SectionPlaneLocal,
    sampling?: SectionSamplingOptions,
  ): Promise<SectionContourState> {
    if (this.disposed || !this.state.active || !this.state.target) {
      return Promise.resolve(this.state);
    }
    const nextPlane = plane ? normalizeSectionPlane(plane) : this.state.plane;
    if (!nextPlane) {
      return Promise.resolve(this.state);
    }
    if (sampling !== undefined) {
      this.sampling = Object.freeze({ ...sampling });
    }
    return this.dispatchCommit(nextPlane, this.sampling, true);
  }

  /**
   * Observe a read-only S-02 `SectionClipState` update (e.g. from `onSectionClipChanged`).
   *
   * - `clip === null` closes the contour session and clears pending work.
   * - When `nodeId`, `localOriginMm`, and `localNormal` are unchanged (for example after an explode
   *   step or reset that only updates `poseRevision` and `SectionClipState.revision`), this is a
   *   strict no-op so pose updates never trigger redundant kernel queries.
   * - When the local plane on the same target changed, invalidates contours in drag mode.
   */
  syncFromClipState(
    clip: SectionClipSnapshotLike | null,
    options?: { readonly occurrenceKey?: string; readonly mode?: 'drag' | 'commit' },
  ): SectionContourState {
    if (this.disposed) return this.state;
    if (clip === null) {
      return this.state.active ? this.close() : this.state;
    }

    const incomingPlane = normalizeSectionPlane({
      origin_mm: clip.localOriginMm,
      normal: clip.localNormal,
    });

    if (this.state.active && this.state.target && this.state.target.nodeId === clip.nodeId) {
      // Pose-only updates (explode/reset) bump SectionClipState.revision without changing local SSOT.
      if (sameLocalSectionPlane(this.state.plane, incomingPlane)) {
        return this.state;
      }
      if (options?.mode === 'commit') {
        void this.commit(incomingPlane);
        return this.state;
      }
      return this.updateDrag(incomingPlane);
    }

    const occurrenceKey = options?.occurrenceKey?.trim();
    if (!occurrenceKey) {
      // Never fabricate an occurrence_key from nodeId: without a real E-02c occurrence key,
      // retire prior contours/requests and stay idle until the caller provides one.
      if (
        options?.mode !== 'commit' &&
        this.state.active &&
        this.state.target === null &&
        this.state.phase === 'idle' &&
        sameLocalSectionPlane(this.state.plane, incomingPlane)
      ) {
        return this.state;
      }
      this.cancelPendingWork();
      this.lastCommit = null;
      return this.transition({
        active: true,
        phase: options?.mode === 'commit' ? 'query_error' : 'idle',
        target: null,
        section_session_id: null,
        plane: incomingPlane,
        plane_revision: this.state.plane_revision + 1,
        request_id: null,
        reused_from_plane_revision: null,
        section_status: null,
        contours: EMPTY_CONTOURS,
        area_valid: false,
        material_area: null,
        raw_edge_count: null,
        raw_vertex_count: null,
        error_code: options?.mode === 'commit' ? 'not_ready' : null,
        message: options?.mode === 'commit' ? 'section target occurrence_key is not available yet' : null,
      });
    }
    return this.open({
      target: { nodeId: clip.nodeId, occurrence_key: occurrenceKey },
      plane: incomingPlane,
      commit: options?.mode === 'commit',
    });
  }

  /** Close sectioning, cancel all pending timers and in-flight requests, and clear contours. */
  close(): SectionContourState {
    if (this.disposed) return this.state;
    this.cancelPendingWork();
    this.lastCommit = null;
    if (!this.state.active && this.state.phase === 'closed') {
      return this.state;
    }
    return this.transition({
      active: false,
      phase: 'closed',
      target: null,
      section_session_id: null,
      plane: null,
      plane_revision: this.state.plane_revision + 1,
      request_id: null,
      reused_from_plane_revision: null,
      section_status: null,
      contours: EMPTY_CONTOURS,
      area_valid: false,
      material_area: null,
      raw_edge_count: null,
      raw_vertex_count: null,
      error_code: null,
      message: null,
    });
  }

  /** Dispose the controller, aborting in-flight work and clearing all subscribers. */
  dispose(): void {
    if (this.disposed) return;
    this.cancelPendingWork();
    this.lastCommit = null;
    this.disposed = true;
    this.listeners.clear();
  }

  private cancelPendingWork(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.inFlight !== null) {
      const current = this.inFlight;
      this.inFlight = null;
      current.controller.abort();
    }
  }

  private async dispatchCommit(
    nextPlane: SectionPlaneLocal,
    sampling: SectionSamplingOptions | undefined,
    bumpRevision: boolean,
  ): Promise<SectionContourState> {
    this.cancelPendingWork();

    const target = this.state.target;
    if (!this.state.active || !target) return this.state;

    const nextRevision = bumpRevision ? this.state.plane_revision + 1 : this.state.plane_revision;

    if (!this.binding) {
      this.lastCommit = null;
      return this.transition({
        phase: 'query_error',
        plane: nextPlane,
        plane_revision: nextRevision,
        request_id: null,
        reused_from_plane_revision: null,
        section_status: null,
        contours: EMPTY_CONTOURS,
        area_valid: false,
        material_area: null,
        raw_edge_count: null,
        raw_vertex_count: null,
        error_code: 'not_ready',
        message: 'section query requires a confirmed active model binding',
      });
    }

    const sessionId = this.state.section_session_id ?? allocateSessionId(this.sessionPrefix);
    const requestId = allocateRequestId();
    const request: SectionRequest = Object.freeze({
      server_instance_id: this.binding.server_instance_id,
      activation_epoch: this.binding.activation_epoch,
      kernel_epoch: this.binding.kernel_epoch,
      binding_id: this.binding.binding_id,
      request_id: requestId,
      occurrence_key: target.occurrence_key,
      section_session_id: sessionId,
      plane_revision: nextRevision,
      origin_mm: nextPlane.origin_mm,
      normal: nextPlane.normal,
      ...(sampling?.samples_per_edge !== undefined ? { samples_per_edge: sampling.samples_per_edge } : {}),
      ...(sampling?.max_chord_error_mm !== undefined ? { max_chord_error_mm: sampling.max_chord_error_mm } : {}),
    });

    if (!isInspectionPayload('section_request', request)) {
      const message = 'section request failed inspection-http-1 contract validation';
      this.lastCommit = {
        binding: this.binding,
        target,
        section_session_id: sessionId,
        plane: nextPlane,
        sampling,
        plane_revision: nextRevision,
        request_id: requestId,
        outcome: {
          kind: 'failed',
          phase: 'query_error',
          section_status: null,
          raw_edge_count: null,
          raw_vertex_count: null,
          error_code: 'invalid_request',
          message,
        },
      };
      return this.transition({
        phase: 'query_error',
        section_session_id: sessionId,
        plane: nextPlane,
        plane_revision: nextRevision,
        request_id: requestId,
        reused_from_plane_revision: null,
        section_status: null,
        contours: EMPTY_CONTOURS,
        area_valid: false,
        material_area: null,
        raw_edge_count: null,
        raw_vertex_count: null,
        error_code: 'invalid_request',
        message,
      });
    }

    const commitRecord: LastCommitRecord = {
      binding: this.binding,
      target,
      section_session_id: sessionId,
      plane: nextPlane,
      sampling,
      plane_revision: nextRevision,
      request_id: requestId,
      outcome: null,
    };
    this.lastCommit = commitRecord;

    const controller = new AbortController();
    const entry: InFlightQuery = { request, controller };
    this.inFlight = entry;

    this.transition({
      phase: 'pending',
      section_session_id: sessionId,
      plane: nextPlane,
      plane_revision: nextRevision,
      request_id: requestId,
      reused_from_plane_revision: null,
      section_status: null,
      contours: EMPTY_CONTOURS,
      area_valid: false,
      material_area: null,
      raw_edge_count: null,
      raw_vertex_count: null,
      error_code: null,
      message: null,
    });

    let raw: unknown;
    try {
      raw = await this.transport(request, controller.signal);
    } catch (error) {
      // 1. Check staleness/abort FIRST: aborted or retired calls are silently ignored, never
      // downgraded to `transport_error`.
      if (!this.isCurrentInFlight(entry)) {
        return this.state;
      }
      this.inFlight = null;
      const message = error instanceof Error && error.message ? error.message : 'section query transport failed';
      commitRecord.outcome = {
        kind: 'failed',
        phase: 'query_error',
        section_status: null,
        raw_edge_count: null,
        raw_vertex_count: null,
        error_code: 'transport_error',
        message,
      };
      return this.transition({
        phase: 'query_error',
        reused_from_plane_revision: null,
        section_status: null,
        contours: EMPTY_CONTOURS,
        area_valid: false,
        material_area: null,
        raw_edge_count: null,
        raw_vertex_count: null,
        error_code: 'transport_error',
        message,
      });
    }

    // 1. Check staleness/abort FIRST before inspecting the reply payload so a stale corrupt
    // reply is silently discarded instead of producing a false protocol error.
    if (!this.isCurrentInFlight(entry)) {
      return this.state;
    }
    this.inFlight = null;

    // 2. Validate against `inspection-http-1` schema (enforces empty 0/0, ready non-empty,
    // open-contour area=null, failure error_code===section_status, finite numbers, etc.).
    if (!isInspectionPayload('section_reply', raw)) {
      return this.transitionProtocolError(commitRecord, 'section reply failed inspection-http-1 schema validation');
    }

    // 3. Validate echoed query & section identity against the active issued request.
    if (!inspectionReplyMatches(request, request, raw)) {
      return this.transitionProtocolError(commitRecord, 'section reply identity does not match the active request');
    }

    return this.applyValidatedReply(commitRecord, raw);
  }

  private isCurrentInFlight(entry: InFlightQuery): boolean {
    if (this.disposed || entry.controller.signal.aborted) return false;
    if (this.inFlight !== entry) return false;
    const s = this.state;
    const req = entry.request;
    if (!s.active || !s.binding || !s.target) return false;
    return (
      s.binding.server_instance_id === req.server_instance_id &&
      s.binding.activation_epoch === req.activation_epoch &&
      s.binding.kernel_epoch === req.kernel_epoch &&
      s.binding.binding_id === req.binding_id &&
      s.target.occurrence_key === req.occurrence_key &&
      s.section_session_id === req.section_session_id &&
      s.plane_revision === req.plane_revision &&
      s.request_id === req.request_id
    );
  }

  private transitionProtocolError(commitRecord: LastCommitRecord, message: string): SectionContourState {
    commitRecord.outcome = {
      kind: 'failed',
      phase: 'protocol_error',
      section_status: null,
      raw_edge_count: null,
      raw_vertex_count: null,
      error_code: 'protocol_error',
      message,
    };
    return this.transition({
      phase: 'protocol_error',
      reused_from_plane_revision: null,
      section_status: null,
      contours: EMPTY_CONTOURS,
      area_valid: false,
      material_area: null,
      raw_edge_count: null,
      raw_vertex_count: null,
      error_code: 'protocol_error',
      message,
    });
  }

  private applyValidatedReply(commitRecord: LastCommitRecord, reply: SectionReply): SectionContourState {
    if (!('section_status' in reply)) {
      commitRecord.outcome = {
        kind: 'failed',
        phase: 'query_error',
        section_status: null,
        raw_edge_count: null,
        raw_vertex_count: null,
        error_code: reply.error_code,
        message: reply.message,
      };
      return this.transition({
        phase: 'query_error',
        reused_from_plane_revision: null,
        section_status: null,
        contours: EMPTY_CONTOURS,
        area_valid: false,
        material_area: null,
        raw_edge_count: null,
        raw_vertex_count: null,
        error_code: reply.error_code,
        message: reply.message,
      });
    }

    if (reply.section_status === 'ready') {
      const contours = freezeContours(reply.contours);
      commitRecord.outcome = {
        kind: 'validated',
        phase: 'ready',
        section_status: 'ready',
        contours,
        area_valid: reply.area_valid,
        material_area: reply.material_area,
        raw_edge_count: reply.raw_edge_count,
        raw_vertex_count: reply.raw_vertex_count,
      };
      return this.transition({
        phase: 'ready',
        reused_from_plane_revision: null,
        section_status: 'ready',
        contours,
        area_valid: reply.area_valid,
        material_area: reply.material_area,
        raw_edge_count: reply.raw_edge_count,
        raw_vertex_count: reply.raw_vertex_count,
        error_code: null,
        message: null,
      });
    }

    if (reply.section_status === 'empty') {
      commitRecord.outcome = {
        kind: 'validated',
        phase: 'empty',
        section_status: 'empty',
        contours: EMPTY_CONTOURS,
        area_valid: false,
        material_area: null,
        raw_edge_count: 0,
        raw_vertex_count: 0,
      };
      return this.transition({
        phase: 'empty',
        reused_from_plane_revision: null,
        section_status: 'empty',
        contours: EMPTY_CONTOURS,
        area_valid: false,
        material_area: null,
        raw_edge_count: 0,
        raw_vertex_count: 0,
        error_code: null,
        message: null,
      });
    }

    // Classified failure statuses: contact_only, filtered_empty, incomplete,
    // precision_unmet, budget_exceeded, solve_failed. Preserve exact status and counts.
    commitRecord.outcome = {
      kind: 'failed',
      phase: reply.section_status,
      section_status: reply.section_status,
      raw_edge_count: reply.raw_edge_count,
      raw_vertex_count: reply.raw_vertex_count,
      error_code: reply.error_code,
      message: reply.message,
    };
    return this.transition({
      phase: reply.section_status,
      reused_from_plane_revision: null,
      section_status: reply.section_status,
      contours: EMPTY_CONTOURS,
      area_valid: false,
      material_area: null,
      raw_edge_count: reply.raw_edge_count,
      raw_vertex_count: reply.raw_vertex_count,
      error_code: reply.error_code,
      message: reply.message,
    });
  }

  private transition(patch: Partial<Omit<SectionContourState, 'state_version' | 'source'>>): SectionContourState {
    const next: SectionContourState = Object.freeze({
      ...this.state,
      ...patch,
      source: this.source,
      state_version: this.state.state_version + 1,
    });
    this.state = next;
    for (const listener of [...this.listeners]) {
      listener(next);
    }
    return next;
  }
}
