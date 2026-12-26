/** IA-05 inspection-record save and import transactions.
 *
 * Saving and importing are gated on the same live model: the publish gate is open (complete publish, ready binding,
 * viewport showing that model), the E-02b stable revision is verified for that binding, and every annotation's
 * occurrence can be resolved on the current instance map.  An import validates the whole file (structure, version,
 * camera, annotation IDs and every anchor) before it touches any viewport or tool state.  Imports receive a
 * page-session operation id; a newer import invalidates an older one, and every asynchronous continuation rechecks
 * that its operation and binding are still current before it commits.  Commit is one synchronous sequence:
 * stop camera animation, reset explode, close section, clean temporary measurement / annotation input, apply the saved
 * camera and the whole annotation list once, and request one presented frame.
 */

import { resolveAnnotationBinding, type AnnotationItem, type AnnotationVec3Mm } from '../scene/annotation-layer';
import { cameraProjectionUsable, cameraProjectsWorldPoints, type DistanceClamp } from './annotation-anchor';
import type { CameraState } from '../scene/renderer';
import type { InspectionGate, PreviewState } from './preview-state';
import type { RevisionLoadResult, ModelRevisionAnswer } from './model-revision-transport';
import {
  INSPECTION_RECORD_SCHEMA,
  checkRecordRevision,
  parseInspectionRecord,
  parseInspectionRecordJson,
  type AnnotationRecord,
  type InspectionDiagnostic,
  type InspectionRecord,
  type InspectionRecordCamera,
  type ParseResult,
  type RecordVerdict,
} from './inspection-record';

/** A binding/session key that changes on every rebind, including a same-version rebind. */
export function previewBindingKey(state: PreviewState): string {
  return [
    state.serverInstanceId,
    state.activationEpoch,
    state.kernelEpoch,
    state.modelPublishId,
    state.bindingId ?? '',
  ].join('|');
}

export function bindingKeyOfGate(gate: InspectionGate): string | null {
  return gate.allowed ? previewBindingKey(gate.state) : null;
}

// -- save -------------------------------------------------------------------------------------

/** Convert one live annotation to the record entry, keeping all text, instance key, local anchor and label offset. */
export function annotationRecordOf(item: AnnotationItem): AnnotationRecord {
  return Object.freeze({
    id: item.id,
    text: item.text,
    occurrenceKey: item.occurrenceKey,
    ...(item.entityId === undefined ? {} : { entityId: item.entityId }),
    ...(item.topologyToken === undefined ? {} : { topologyToken: item.topologyToken }),
    localCadPointMm: Object.freeze([item.localCadPointMm[0], item.localCadPointMm[1], item.localCadPointMm[2]] as const),
    label_offset_local_mm: Object.freeze([
      item.label_offset_local_mm[0], item.label_offset_local_mm[1], item.label_offset_local_mm[2],
    ] as const),
    ...(item.poseRevision === undefined ? {} : { poseRevision: item.poseRevision }),
    anchor_world_mm_at_save: Object.freeze([
      item.anchor_world_mm_at_save[0], item.anchor_world_mm_at_save[1], item.anchor_world_mm_at_save[2],
    ] as const),
  });
}

export type BuildRecordInput = {
  readonly notebook: string;
  readonly modelRevision: string;
  readonly bindingId?: string | null;
  readonly camera: InspectionRecordCamera;
  readonly annotations: readonly AnnotationItem[];
};

/** Build and fully validate a formal record.  All annotations are saved, including clipped or occluded ones. */
export function buildInspectionRecord(input: BuildRecordInput): ParseResult<InspectionRecord> {
  const candidate = {
    schema: INSPECTION_RECORD_SCHEMA,
    model: {
      notebook: input.notebook,
      modelRevision: input.modelRevision,
      ...(input.bindingId ? { bindingId: input.bindingId } : {}),
    },
    camera: {
      position: [...input.camera.position],
      target: [...input.camera.target],
      up: [...input.camera.up],
      fov_deg: input.camera.fov_deg,
      ...(input.camera.projection === undefined ? {} : { projection: input.camera.projection }),
      width: input.camera.width,
      height: input.camera.height,
    },
    annotations: input.annotations.map(annotationRecordOf),
  };
  return parseInspectionRecord(candidate);
}

/** Canonical-ish, readable JSON for download: two-space indent and a trailing newline. */
export function inspectionRecordJson(record: InspectionRecord): string {
  return `${JSON.stringify(record, null, 2)}\n`;
}

/** Plain CameraState from the viewport accepted by the record builder (projection preserved). */
export function cameraRecordOf(camera: CameraState): InspectionRecordCamera {
  return Object.freeze({
    position: Object.freeze([camera.position[0], camera.position[1], camera.position[2]] as const),
    target: Object.freeze([camera.target[0], camera.target[1], camera.target[2]] as const),
    up: Object.freeze([camera.up[0], camera.up[1], camera.up[2]] as const),
    fov_deg: camera.fov_deg,
    ...(camera.projection === undefined ? {} : { projection: camera.projection }),
    width: camera.width,
    height: camera.height,
  });
}

// -- anchors ----------------------------------------------------------------------------------

export type OccurrenceInfo = {
  readonly occurrenceKey: string;
  readonly definitionBindingKey?: string;
};

/** The current instance map the record's anchors are resolved against. */
export type AnchorSource = {
  nodeIdForOccurrence(occurrenceKey: string): string | null;
  nodeOccurrence(nodeId: string): OccurrenceInfo | null;
};

/** Model nodes that have no complete, unique occurrence mapping on the current binding. */
export function incompleteInstanceMappings(
  nodes: readonly { readonly node_id: string }[],
  source: AnchorSource,
): readonly string[] {
  const seen = new Set<string>();
  const missing: string[] = [];
  for (const node of nodes) {
    const occurrence = source.nodeOccurrence(node.node_id);
    if (!occurrence || occurrence.occurrenceKey.length === 0
      || typeof occurrence.definitionBindingKey !== 'string' || occurrence.definitionBindingKey.length === 0) {
      missing.push(node.node_id);
      continue;
    }
    if (seen.has(occurrence.occurrenceKey)) {
      missing.push(node.node_id);
      continue;
    }
    if (source.nodeIdForOccurrence(occurrence.occurrenceKey) !== node.node_id) {
      missing.push(node.node_id);
      continue;
    }
    seen.add(occurrence.occurrenceKey);
  }
  return Object.freeze(missing);
}

export type AnchorProblem = {
  readonly index: number;
  readonly id: string;
  readonly problem: 'occurrence' | 'node' | 'binding';
  readonly value: string;
};

export type AnchorResolution =
  | { readonly ok: true; readonly items: readonly AnnotationItem[] }
  | { readonly ok: false; readonly problems: readonly AnchorProblem[] };

export type ImportAnchorContext = {
  readonly bindingId: string | null;
  readonly modelRevision: string;
  readonly poseRevision?: number;
};

/** Resolve every annotation on the current instance map, collecting every failure in file order (no partial list). */
export function resolveAnnotationRecords(
  records: readonly AnnotationRecord[],
  source: AnchorSource,
  context: ImportAnchorContext,
): AnchorResolution {
  const items: AnnotationItem[] = [];
  const problems: AnchorProblem[] = [];
  records.forEach((record, index) => {
    let nodeId: string | null = null;
    let occurrence: OccurrenceInfo | null = null;
    if (record.occurrenceKey !== undefined) {
      nodeId = source.nodeIdForOccurrence(record.occurrenceKey);
      occurrence = nodeId === null ? null : source.nodeOccurrence(nodeId);
      if (nodeId === null || occurrence === null || occurrence.occurrenceKey !== record.occurrenceKey) {
        problems.push({ index, id: record.id, problem: 'occurrence', value: record.occurrenceKey });
        return;
      }
    } else if (record.nodeId !== undefined) {
      occurrence = source.nodeOccurrence(record.nodeId);
      if (occurrence === null) {
        problems.push({ index, id: record.id, problem: 'node', value: record.nodeId });
        return;
      }
      nodeId = record.nodeId;
    } else {
      problems.push({ index, id: record.id, problem: 'occurrence', value: '' });
      return;
    }
    const local: AnnotationVec3Mm = Object.freeze([
      record.localCadPointMm[0], record.localCadPointMm[1], record.localCadPointMm[2],
    ] as const);
    const offset: AnnotationVec3Mm = Object.freeze([
      record.label_offset_local_mm[0], record.label_offset_local_mm[1], record.label_offset_local_mm[2],
    ] as const);
    const world: AnnotationVec3Mm = Object.freeze([
      record.anchor_world_mm_at_save[0], record.anchor_world_mm_at_save[1], record.anchor_world_mm_at_save[2],
    ] as const);
    items.push(Object.freeze({
      id: record.id,
      text: record.text,
      occurrenceKey: occurrence.occurrenceKey,
      nodeId,
      ...(occurrence.definitionBindingKey !== undefined ? { definitionBindingKey: occurrence.definitionBindingKey } : {}),
      ...(record.entityId !== undefined ? { entityId: record.entityId } : {}),
      ...(record.topologyToken !== undefined ? { topologyToken: record.topologyToken } : {}),
      localCadPointMm: local,
      label_offset_local_mm: offset,
      ...(context.poseRevision !== undefined
        ? { poseRevision: context.poseRevision }
        : record.poseRevision !== undefined ? { poseRevision: record.poseRevision } : {}),
      anchor_world_mm_at_save: world,
      bindingId: context.bindingId,
      modelRevision: context.modelRevision,
    }));
  });
  return problems.length > 0 ? { ok: false, problems } : { ok: true, items };
}

export type AnnotationMappingContext = {
  readonly bindingId: string | null;
  readonly gateAllowed: boolean;
  readonly revision?: { readonly status: 'verified' | 'unverifiable'; readonly modelRevision: string | null } | null;
};

/** Save-side mapping check: every note must resolve on the live instance map and be current or safely restored for
 * the current binding/revision.  An old note left "pending model check" (e.g. geometry changed 2→1 mm) is refused
 * instead of being re-stamped with the new version. */
export function annotationMappingProblems(
  items: readonly AnnotationItem[],
  source: AnchorSource,
  context: AnnotationMappingContext,
): readonly AnchorProblem[] {
  const problems: AnchorProblem[] = [];
  items.forEach((item, index) => {
    const nodeId = source.nodeIdForOccurrence(item.occurrenceKey);
    const occurrence = nodeId === null ? null : source.nodeOccurrence(nodeId);
    if (nodeId === null || occurrence === null || occurrence.occurrenceKey !== item.occurrenceKey) {
      problems.push({ index, id: item.id, problem: 'occurrence', value: item.occurrenceKey });
      return;
    }
    if (context.bindingId === null || item.bindingId === undefined || item.bindingId === null) {
      problems.push({ index, id: item.id, problem: 'binding', value: item.bindingId ?? 'none' });
      return;
    }
    const resolution = resolveAnnotationBinding(item, {
      bindingId: context.bindingId,
      gateAllowed: context.gateAllowed,
      revision: context.revision ?? null,
      nodeOccurrence: (id) => {
        const found = source.nodeOccurrence(id);
        return found && found.definitionBindingKey !== undefined
          ? { occurrenceKey: found.occurrenceKey, definitionBindingKey: found.definitionBindingKey }
          : null;
      },
      nodeIdForOccurrence: (key) => source.nodeIdForOccurrence(key),
    });
    if (resolution.status !== 'current' && resolution.status !== 'restored') {
      problems.push({ index, id: item.id, problem: 'binding', value: item.bindingId });
    }
  });
  return Object.freeze(problems);
}

// -- import transaction ------------------------------------------------------------------------

export type ImportOwner = {
  readonly id: number;
  readonly bindingKey: string;
};

/** One coordinator per page session: monotonically increasing operation ids and the current writer. */
export class InspectionImportCoordinator {
  private nextId = 0;
  private latest: ImportOwner | null = null;

  /** Start a new operation; any older uncommitted operation is immediately invalidated. */
  begin(bindingKey: string): ImportOwner {
    const owner = Object.freeze({ id: ++this.nextId, bindingKey });
    this.latest = owner;
    return owner;
  }

  /** Whether *owner* is still the newest operation (even if its binding later changed). */
  isLatest(owner: ImportOwner): boolean {
    return this.latest?.id === owner.id;
  }

  /** Whether *owner* is the newest operation and still names the current binding key. */
  isCurrent(owner: ImportOwner, currentBindingKey: string | null): boolean {
    return this.latest?.id === owner.id
      && this.latest.bindingKey === owner.bindingKey
      && currentBindingKey !== null
      && owner.bindingKey === currentBindingKey;
  }

  /** The current operation id, for diagnostics/tests. */
  get latestId(): number | null {
    return this.latest?.id ?? null;
  }
}

export type ImportPlan = {
  readonly record: InspectionRecord;
  readonly annotations: readonly AnnotationItem[];
  readonly camera: InspectionRecordCamera;
  readonly modelRevision: string;
  readonly bindingKey: string;
  readonly state: PreviewState;
};

export type ImportOutcome =
  | { readonly kind: 'imported'; readonly owner: ImportOwner; readonly plan: ImportPlan }
  | { readonly kind: 'not-ready'; readonly owner: ImportOwner; readonly reason: string; readonly message?: string }
  | { readonly kind: 'read-failed'; readonly owner: ImportOwner; readonly message: string }
  | { readonly kind: 'invalid-record'; readonly owner: ImportOwner; readonly errors: readonly InspectionDiagnostic[] }
  | { readonly kind: 'superseded'; readonly owner: ImportOwner }
  | { readonly kind: 'revision-failed'; readonly owner: ImportOwner; readonly code: string; readonly message: string }
  | { readonly kind: 'unverifiable'; readonly owner: ImportOwner; readonly problems: readonly unknown[]; readonly message: string }
  | { readonly kind: 'version-mismatch'; readonly owner: ImportOwner; readonly verdict: RecordVerdict }
  | { readonly kind: 'rejected-version'; readonly owner: ImportOwner; readonly verdict: RecordVerdict }
  | { readonly kind: 'anchors-unresolved'; readonly owner: ImportOwner; readonly problems: readonly AnchorProblem[] }
  | { readonly kind: 'stale-before-commit'; readonly owner: ImportOwner; readonly reason: string }
  | { readonly kind: 'commit-failed'; readonly owner: ImportOwner; readonly message: string; readonly rolledBack: boolean };

export type ImportHooks<Snapshot> = {
  /** Current publish gate. */
  gate(): InspectionGate;
  /** Monotonic invalidation token from PreviewStateStore; changing across an await invalidates this operation. */
  invalidationToken?(): number | string | null;
  /** Whether every live model node has a complete unique occurrence mapping on *state*'s binding. */
  instanceMappingReady?(state: PreviewState): boolean;
  /** The actual viewport receiving the restored camera (CSS pixels); validation uses this aspect, not file size. */
  viewportSize?(): { readonly width: number; readonly height: number } | null;
  /** The trackball's eye-to-target distance bounds, to frame the projection as the first rendered frame will. */
  distanceClamp?(): DistanceClamp | null;
  /** World points (Three world metres) the restored camera must project to finite screen coordinates (each anchor). */
  projectionWorldPoints?(items: readonly AnnotationItem[]): readonly (readonly [number, number, number])[] | null;
  /** Read or validate the file; receives the operation's owner so the page can abort an older read. */
  readText?: (owner: ImportOwner) => Promise<string> | string;
  /** Parse JSON text (defaults to `parseInspectionRecordJson`, for tests/alternate editors). */
  parse?: (text: string) => ParseResult<InspectionRecord>;
  /** Ask for the stable revision of *state*'s binding (E-02b transport). */
  loadRevision(state: PreviewState, owner: ImportOwner): Promise<RevisionLoadResult>;
  /** Resolve all annotations on the current instance map. */
  resolve(record: InspectionRecord, state: PreviewState, revision: ModelRevisionAnswer): AnchorResolution;
  /** Recheck mapping/version just before commit; return a non-null reason to abort. */
  recheck(plan: ImportPlan, state: PreviewState, revision: ModelRevisionAnswer, owner: ImportOwner): string | null;
  /** Read-only snapshot taken immediately before the synchronous commit (only called after all validation). */
  snapshot(owner: ImportOwner): Snapshot;
  /** Synchronous commit: stop animation, reset tools, apply camera/projection and all annotations once. */
  apply(plan: ImportPlan, snapshot: Snapshot, owner: ImportOwner): void;
  /** Restore *snapshot* after an apply fault, only called while *owner* still owns the binding and transaction. */
  rollback(snapshot: Snapshot, plan: ImportPlan, owner: ImportOwner, cause: unknown): void;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cameraViewportError(
  camera: InspectionRecord['camera'],
  viewport: { readonly width: number; readonly height: number } | null,
  distanceClamp: DistanceClamp | null,
  worldPoints: readonly (readonly [number, number, number])[] | null,
): InspectionDiagnostic | null {
  const width = viewport === null ? camera.width : Math.max(1, Math.round(viewport.width));
  const height = viewport === null ? camera.height : Math.max(1, Math.round(viewport.height));
  const input = { ...camera, width, height };
  const clamp = distanceClamp ?? undefined;
  if (cameraProjectionUsable(input, clamp)) {
    if (cameraProjectsWorldPoints(input, clamp, worldPoints ?? [])) return null;
    // A bad sightline also fails without anchors. Keep the existing projection diagnostic for anchor overflow.
    if (!worldPoints?.length || !cameraProjectsWorldPoints(input, clamp, [])) {
      return {
        code: 'invalid-value',
        path: 'camera.target',
        message: 'the camera must still face its target with a valid up direction after distance clamping',
      };
    }
  }
  return {
    code: 'invalid-value',
    path: 'camera.fov_deg',
    message: 'camera projection matrix and its inverse must be usable in the actual viewport',
  };
}

/** Run one import through validation, pre-commit rechecks and one synchronous commit. */
export async function performInspectionImport<Snapshot>(
  source: string | ((owner: ImportOwner) => Promise<string> | string),
  coordinator: InspectionImportCoordinator,
  hooks: ImportHooks<Snapshot>,
): Promise<ImportOutcome> {
  const initialGate = hooks.gate();
  const initialKey = bindingKeyOfGate(initialGate);
  const initialToken = hooks.invalidationToken?.() ?? null;
  const tokenStillValid = () => hooks.invalidationToken === undefined
    || Object.is(hooks.invalidationToken(), initialToken);
  const owner = coordinator.begin(initialKey ?? '');
  if (!initialGate.allowed) {
    return { kind: 'not-ready', owner, reason: initialGate.reason };
  }
  if (hooks.instanceMappingReady && !hooks.instanceMappingReady(initialGate.state)) {
    return { kind: 'not-ready', owner, reason: 'mapping' };
  }

  let text: string;
  try {
    text = typeof source === 'function'
      ? await source(owner)
      : typeof hooks.readText === 'function'
        ? await hooks.readText(owner)
        : source;
  } catch (error) {
    if (!coordinator.isLatest(owner)) return { kind: 'superseded', owner };
    return { kind: 'read-failed', owner, message: errorMessage(error) };
  }

  // A newer file read may have started while this one was loading.
  if (!coordinator.isLatest(owner)) return { kind: 'superseded', owner };
  if (!tokenStillValid()) return { kind: 'stale-before-commit', owner, reason: 'invalidated' };
  const afterRead = hooks.gate();
  if (!coordinator.isCurrent(owner, bindingKeyOfGate(afterRead))) {
    return { kind: 'stale-before-commit', owner, reason: 'binding' };
  }

  const parsed = (hooks.parse ?? parseInspectionRecordJson)(text);
  if (!parsed.ok) return { kind: 'invalid-record', owner, errors: parsed.errors };
  const cameraError = cameraViewportError(
    parsed.value.camera, hooks.viewportSize?.() ?? null, hooks.distanceClamp?.() ?? null, null,
  );
  if (cameraError) return { kind: 'invalid-record', owner, errors: [cameraError] };

  let loaded: RevisionLoadResult;
  try {
    loaded = await hooks.loadRevision(initialGate.state, owner);
  } catch (error) {
    loaded = { ok: false, code: 'transport_error', message: errorMessage(error), status: 0 };
  }
  if (!coordinator.isLatest(owner)) return { kind: 'superseded', owner };
  if (!tokenStillValid()) return { kind: 'stale-before-commit', owner, reason: 'invalidated' };
  const afterRevisionGate = hooks.gate();
  if (!coordinator.isCurrent(owner, bindingKeyOfGate(afterRevisionGate))) {
    return { kind: 'stale-before-commit', owner, reason: 'binding' };
  }
  if (afterRevisionGate.allowed && hooks.instanceMappingReady && !hooks.instanceMappingReady(afterRevisionGate.state)) {
    return { kind: 'stale-before-commit', owner, reason: 'mapping' };
  }
  if (!loaded.ok) {
    if (loaded.code === 'stale_model' || loaded.code === 'not_ready') {
      return { kind: 'not-ready', owner, reason: loaded.code, message: loaded.message };
    }
    return { kind: 'revision-failed', owner, code: loaded.code, message: loaded.message };
  }

  const revision = loaded.revision;
  // Formal entry always judges by modelRevision: legacy-only files are refused even when the current model is
  // unverifiable, and a record with a real modelRevision gets the current model's unverifiable reasons.
  const verdict = checkRecordRevision(parsed.value, {
    status: revision.status,
    model_revision: revision.modelRevision,
    problems: revision.problems,
  });
  if (!verdict.accepted) {
    if (verdict.verdict === 'different') return { kind: 'version-mismatch', owner, verdict };
    if (verdict.verdict === 'unverifiable') {
      return { kind: 'unverifiable', owner, problems: revision.problems, message: verdict.message };
    }
    return { kind: 'rejected-version', owner, verdict };
  }
  const verifiedRevision = revision.modelRevision;
  if (verifiedRevision === null) {
    return { kind: 'unverifiable', owner, problems: revision.problems, message: verdict.message };
  }
  if (revision.notebook !== undefined && parsed.value.model.notebook !== revision.notebook) {
    return {
      kind: 'version-mismatch',
      owner,
      verdict: {
        verdict: 'different',
        accepted: false,
        message: 'the record names another notebook than the open model',
      },
    };
  }

  const resolved = hooks.resolve(parsed.value, initialGate.state, revision);
  if (!resolved.ok) return { kind: 'anchors-unresolved', owner, problems: resolved.problems };
  const plan: ImportPlan = Object.freeze({
    record: parsed.value,
    annotations: resolved.items,
    camera: parsed.value.camera,
    modelRevision: verifiedRevision,
    bindingKey: initialKey as string,
    state: initialGate.state,
  });

  // Recheck before touching the viewport: newer import, rebind/invalidation, gate close or changed mapping all exit
  // before stopping an animation or cleaning a tool.
  if (!coordinator.isLatest(owner)) return { kind: 'superseded', owner };
  if (!tokenStillValid()) return { kind: 'stale-before-commit', owner, reason: 'invalidated' };
  const preGate = hooks.gate();
  const preKey = bindingKeyOfGate(preGate);
  if (!preGate.allowed) return { kind: 'stale-before-commit', owner, reason: preGate.reason };
  if (!coordinator.isCurrent(owner, preKey)) return { kind: 'stale-before-commit', owner, reason: 'binding' };
  const recheck = hooks.recheck(plan, preGate.state, revision, owner);
  if (recheck !== null) return { kind: 'stale-before-commit', owner, reason: recheck };

  // The candidate projection must stay usable in the actual receiving viewport right up to the commit (finite,
  // invertible matrices at renderer precision), and the target and every anchor must project to finite screen
  // coordinates; re-read the viewport in case it was resized while preparing.
  const projectionError = cameraViewportError(
    parsed.value.camera,
    hooks.viewportSize?.() ?? null,
    hooks.distanceClamp?.() ?? null,
    hooks.projectionWorldPoints?.(resolved.items) ?? null,
  );
  if (projectionError) return { kind: 'invalid-record', owner, errors: [projectionError] };
  // One last owner check immediately before the synchronous commit.
  if (!tokenStillValid()) return { kind: 'stale-before-commit', owner, reason: 'invalidated' };
  if (!coordinator.isCurrent(owner, bindingKeyOfGate(hooks.gate()))) {
    return { kind: 'stale-before-commit', owner, reason: 'binding' };
  }
  let snapshot: Snapshot;
  try {
    snapshot = hooks.snapshot(owner);
  } catch (error) {
    return { kind: 'commit-failed', owner, message: errorMessage(error), rolledBack: false };
  }
  try {
    hooks.apply(plan, snapshot, owner);
    return { kind: 'imported', owner, plan };
  } catch (error) {
    const failure = hooks.gate();
    const stillMine = coordinator.isCurrent(owner, bindingKeyOfGate(failure));
    if (!stillMine) {
      // A newer import (or a rebind) owns the viewport now: this late failure must not roll anything back.
      return { kind: 'commit-failed', owner, message: errorMessage(error), rolledBack: false };
    }
    try {
      hooks.rollback(snapshot, plan, owner, error);
      return { kind: 'commit-failed', owner, message: errorMessage(error), rolledBack: true };
    } catch (rollbackError) {
      return {
        kind: 'commit-failed',
        owner,
        message: `${errorMessage(error)}; rollback failed: ${errorMessage(rollbackError)}`,
        rolledBack: false,
      };
    }
  }
}

// -- save transaction --------------------------------------------------------------------------

export type SaveOutcome =
  | { readonly kind: 'saved'; readonly record: InspectionRecord; readonly json: string }
  | { readonly kind: 'not-ready'; readonly reason: string; readonly message?: string }
  | { readonly kind: 'revision-failed'; readonly code: string; readonly message: string }
  | { readonly kind: 'unverifiable'; readonly problems: readonly unknown[]; readonly message: string }
  | { readonly kind: 'mapping-incomplete'; readonly problems: readonly AnchorProblem[] }
  | { readonly kind: 'invalid-record'; readonly errors: readonly InspectionDiagnostic[] }
  | { readonly kind: 'stale'; readonly reason: string };

export type SaveHooks = {
  notebook: string;
  gate(): InspectionGate;
  /** Monotonic invalidation token; a change while the revision request is in flight cancels the save. */
  invalidationToken?(): number | string | null;
  /** Whether every live model node has a complete unique occurrence mapping on *state*'s binding. */
  instanceMappingReady?(state: PreviewState): boolean;
  loadRevision(state: PreviewState): Promise<RevisionLoadResult>;
  /** The current annotation list (all notes, including clipped/occluded ones). */
  annotations(): readonly AnnotationItem[];
  /** The current viewport camera. */
  camera(): CameraState;
  /** Check that every current annotation resolves on the live model and belongs to the current model/binding. */
  resolveMapping(
    annotations: readonly AnnotationItem[],
    state: PreviewState,
    revision: ModelRevisionAnswer | null,
  ): readonly AnchorProblem[];
  /** Current displayed world anchor (CAD mm) for an annotation, so a re-save after reset does not keep a stale point. */
  anchorWorldMm?(item: AnnotationItem, state: PreviewState): readonly [number, number, number] | null;
  /** Current display pose revision, so a re-save after a reset does not keep an old poseRevision. */
  poseRevision?(item: AnnotationItem, state: PreviewState): number | null;
};

/**
 * Save the current inspection after verifying the same live model and stable revision.  Gate, mapping and revision
 * are checked again after the asynchronous revision call; a stale result is never stamped on a changed model.
 */
export async function performInspectionSave(hooks: SaveHooks): Promise<SaveOutcome> {
  const initialGate = hooks.gate();
  if (!initialGate.allowed) return { kind: 'not-ready', reason: initialGate.reason };
  const initialKey = previewBindingKey(initialGate.state);
  const initialToken = hooks.invalidationToken?.() ?? null;
  const tokenStillValid = () => hooks.invalidationToken === undefined
    || Object.is(hooks.invalidationToken(), initialToken);
  if (hooks.instanceMappingReady && !hooks.instanceMappingReady(initialGate.state)) {
    return { kind: 'not-ready', reason: 'mapping' };
  }

  const before = hooks.annotations();
  const mappingBefore = hooks.resolveMapping(before, initialGate.state, null);
  if (mappingBefore.length > 0) return { kind: 'mapping-incomplete', problems: mappingBefore };

  let loaded: RevisionLoadResult;
  try {
    loaded = await hooks.loadRevision(initialGate.state);
  } catch (error) {
    loaded = { ok: false, code: 'transport_error', message: errorMessage(error), status: 0 };
  }
  if (!tokenStillValid()) return { kind: 'stale', reason: 'invalidated' };
  const afterGate = hooks.gate();
  if (!afterGate.allowed) return { kind: 'stale', reason: afterGate.reason };
  if (previewBindingKey(afterGate.state) !== initialKey) return { kind: 'stale', reason: 'binding' };
  if (hooks.instanceMappingReady && !hooks.instanceMappingReady(afterGate.state)) {
    return { kind: 'stale', reason: 'mapping' };
  }
  if (!loaded.ok) {
    if (loaded.code === 'stale_model' || loaded.code === 'not_ready') {
      return { kind: 'not-ready', reason: loaded.code, message: loaded.message };
    }
    return { kind: 'revision-failed', code: loaded.code, message: loaded.message };
  }
  const revision = loaded.revision;
  if (revision.status !== 'verified' || revision.modelRevision === null) {
    return { kind: 'unverifiable', problems: revision.problems, message: 'the current model cannot be verified' };
  }
  if (revision.notebook !== undefined && revision.notebook !== hooks.notebook) {
    return { kind: 'stale', reason: 'notebook' };
  }
  // Capture the annotations and camera at the commit point, after the model/version were rechecked.
  const annotations = hooks.annotations();
  const mapping = hooks.resolveMapping(annotations, afterGate.state, revision);
  if (mapping.length > 0) return { kind: 'mapping-incomplete', problems: mapping };
  // The saved world point is the displayed pose at this save, not the pose from when an imported note was created.
  const savedAnnotations = annotations.map((item) => {
    const world = hooks.anchorWorldMm?.(item, afterGate.state) ?? null;
    const pose = hooks.poseRevision?.(item, afterGate.state) ?? null;
    const nextWorld = world !== null && world.every(Number.isFinite)
      ? Object.freeze([world[0], world[1], world[2]] as const)
      : null;
    const nextPose = pose !== null && Number.isSafeInteger(pose) && pose >= 0 ? pose : null;
    if (nextWorld === null && nextPose === null) return item;
    return Object.freeze({
      ...item,
      ...(nextWorld === null ? {} : { anchor_world_mm_at_save: nextWorld }),
      ...(nextPose === null ? {} : { poseRevision: nextPose }),
    });
  });
  const camera = hooks.camera();
  const built = buildInspectionRecord({
    notebook: hooks.notebook,
    modelRevision: revision.modelRevision,
    bindingId: afterGate.state.bindingId,
    camera: cameraRecordOf(camera),
    annotations: savedAnnotations,
  });
  if (!built.ok) return { kind: 'invalid-record', errors: built.errors };
  return { kind: 'saved', record: built.value, json: inspectionRecordJson(built.value) };
}

// -- one-commit restore ------------------------------------------------------------------------

export type RestoreControls = {
  stopCameraAnimation(): void;
  resetExplode(): void;
  closeSection(): void;
  stopAnnotations(): void;
  stopMeasurement(): void;
  setCamera(camera: InspectionRecordCamera): void;
  /** Atomically replace the annotation state and the viewport annotation layer (called once). */
  setAnnotations(annotations: readonly AnnotationItem[]): void;
  /** Ask for the one presented frame that publishes the restored camera and annotations together. */
  requestFrame(): void;
};

/** The synchronous commit order for a validated import: stop old work, reset transient tools, apply once. */
export function commitInspectionRestore(plan: ImportPlan, controls: RestoreControls): void {
  controls.stopCameraAnimation();
  controls.resetExplode();
  controls.closeSection();
  controls.stopAnnotations();
  controls.stopMeasurement();
  controls.setCamera(plan.camera);
  controls.setAnnotations(plan.annotations);
  controls.requestFrame();
}

/** Compare two binding states for an import recheck (same session, activation, kernel, publish and binding). */
export function isSameImportBinding(plan: ImportPlan, state: PreviewState): boolean {
  return plan.bindingKey === previewBindingKey(state);
}

/** Recompute the resolved anchor items against the live instance map and compare with *plan*. */
export function anchorsStillResolve(plan: ImportPlan, source: AnchorSource): boolean {
  const checked = resolveAnnotationRecords(plan.record.annotations, source, {
    bindingId: plan.state.bindingId,
    modelRevision: plan.modelRevision,
    ...(plan.annotations[0]?.poseRevision === undefined ? {} : { poseRevision: plan.annotations[0].poseRevision }),
  });
  if (!checked.ok || checked.items.length !== plan.annotations.length) return false;
  return checked.items.every((item, index) => {
    const planned = plan.annotations[index];
    return item.id === planned.id
      && item.nodeId === planned.nodeId
      && item.occurrenceKey === planned.occurrenceKey
      && item.definitionBindingKey === planned.definitionBindingKey;
  });
}
