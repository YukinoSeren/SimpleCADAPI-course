import { describe, expect, it, vi } from 'vitest';

import fixture from '../../../test/fixtures/preview_state/pair.json';
import type { AnnotationItem } from '../scene/annotation-layer';
import type { CameraState } from '../scene/renderer';
import {
  INSPECTION_RECORD_SCHEMA,
  parseInspectionRecordJson,
  type InspectionRecord,
} from './inspection-record';
import {
  InspectionImportCoordinator,
  anchorsStillResolve,
  annotationMappingProblems,
  annotationRecordOf,
  buildInspectionRecord,
  incompleteInstanceMappings,
  cameraRecordOf,
  commitInspectionRestore,
  inspectionRecordJson,
  performInspectionImport,
  performInspectionSave,
  previewBindingKey,
  resolveAnnotationRecords,
  type AnchorSource,
  type ImportHooks,
  type ImportPlan,
  type SaveHooks,
} from './inspection-session';
import type { ModelRevisionAnswer, RevisionLoadResult } from './model-revision-transport';
import { parsePreviewState, type InspectionGate, type PreviewState } from './preview-state';

const SHA_A = `sha256:${'a'.repeat(64)}`;
const SHA_B = `sha256:${'b'.repeat(64)}`;

const parsedBound = parsePreviewState(fixture.bound);
if (!parsedBound.ok) throw new Error(parsedBound.error);
const STATE: PreviewState = parsedBound.value;
const OTHER_BINDING_STATE: PreviewState = Object.freeze({
  ...STATE,
  bindingId: `${STATE.bindingId}-rebound`,
  transportSeq: STATE.transportSeq + 1,
});

const CAMERA: CameraState = {
  position: [10, 20, 30],
  target: [0, 0, 0],
  up: [0, 0, 1],
  fov_deg: 42,
  width: 800,
  height: 600,
  projection: 'perspective',
};

function item(id: string, overrides: Partial<AnnotationItem> = {}): AnnotationItem {
  return Object.freeze({
    id,
    text: `note ${id}`,
    occurrenceKey: 'occ/root/shell',
    nodeId: 'node/root/shell',
    definitionBindingKey: 'def/shell@sha',
    entityId: `entity/shell/face/f${id}`,
    topologyToken: `f${id}`,
    localCadPointMm: [1, 2, 3] as const,
    label_offset_local_mm: [4, 5, 6] as const,
    poseRevision: 2,
    anchor_world_mm_at_save: [11, 22, 33] as const,
    bindingId: STATE.bindingId,
    modelRevision: SHA_A,
    ...overrides,
  });
}

function anchorSource(): AnchorSource {
  return {
    nodeIdForOccurrence: (key) => (key === 'occ/root/shell' ? 'node/root/shell' : null),
    nodeOccurrence: (nodeId) => (nodeId === 'node/root/shell'
      ? { occurrenceKey: 'occ/root/shell', definitionBindingKey: 'def/shell@sha' }
      : null),
  };
}

function recordValue(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    schema: INSPECTION_RECORD_SCHEMA,
    model: { notebook: 'pair.py', modelRevision: SHA_A },
    camera: {
      position: [10, 20, 30],
      target: [0, 0, 0],
      up: [0, 0, 1],
      fov_deg: 42,
      projection: 'perspective',
      width: 800,
      height: 600,
    },
    annotations: [
      {
        id: 'a1',
        text: 'hole',
        occurrenceKey: 'occ/root/shell',
        localCadPointMm: [1, 2, 3],
        label_offset_local_mm: [4, 5, 6],
        poseRevision: 7,
        anchor_world_mm_at_save: [11, 22, 33],
      },
    ],
    ...overrides,
  };
}

function recordOf(value: unknown = recordValue()): InspectionRecord {
  const parsed = parseInspectionRecordJson(JSON.stringify(value));
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  return parsed.value;
}

const VERIFIED: ModelRevisionAnswer = Object.freeze({
  status: 'verified',
  modelRevision: SHA_A,
  problems: Object.freeze([]),
  notebook: 'pair.py',
  wire: { status: 'verified', model_revision: SHA_A },
});

function openGate(state: PreviewState = STATE): InspectionGate {
  return { allowed: true, state };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function importHooks(overrides: Partial<ImportHooks<{ camera: CameraState; annotations: readonly AnnotationItem[] }>> = {}) {
  const apply = vi.fn();
  const rollback = vi.fn();
  const snapshot = vi.fn(() => ({ camera: CAMERA, annotations: [item('old')] }));
  const loadRevision = vi.fn(async (): Promise<RevisionLoadResult> => ({ ok: true, revision: VERIFIED }));
  const hooks: ImportHooks<{ camera: CameraState; annotations: readonly AnnotationItem[] }> = {
    gate: () => openGate(),
    loadRevision,
    resolve: (record, state, revision) => resolveAnnotationRecords(record.annotations, anchorSource(), {
      bindingId: state.bindingId,
      modelRevision: revision.modelRevision ?? '',
      poseRevision: 9,
    }),
    recheck: () => null,
    snapshot,
    apply,
    rollback,
    ...overrides,
  };
  return { hooks, apply, rollback, snapshot, loadRevision };
}

describe('record serialisation', () => {
  it('saves every annotation including hidden ones and preserves text, instance key, local anchor and label offset', () => {
    const annotations = [item('a1'), item('a2', { text: 'hidden note', localCadPointMm: [7, 8, 9] as const })];
    const built = buildInspectionRecord({
      notebook: 'pair.py',
      modelRevision: SHA_A,
      bindingId: STATE.bindingId,
      camera: cameraRecordOf(CAMERA),
      annotations,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.value.model).toEqual({ notebook: 'pair.py', modelRevision: SHA_A, bindingId: STATE.bindingId });
    expect(built.value.camera.projection).toBe('perspective');
    expect(built.value.annotations).toHaveLength(2);
    expect(built.value.annotations[1]).toMatchObject({
      id: 'a2', text: 'hidden note', occurrenceKey: 'occ/root/shell',
      localCadPointMm: [7, 8, 9], label_offset_local_mm: [4, 5, 6], anchor_world_mm_at_save: [11, 22, 33],
    });
    const round = parseInspectionRecordJson(inspectionRecordJson(built.value));
    expect(round.ok).toBe(true);
    if (round.ok) expect(round.value.annotations.map((entry) => entry.id)).toEqual(['a1', 'a2']);
  });

  it('rejects a camera whose up vector is collinear with its sightline', () => {
    const built = buildInspectionRecord({
      notebook: 'pair.py',
      modelRevision: SHA_A,
      camera: { ...cameraRecordOf(CAMERA), position: [0, 0, 5], target: [0, 0, 0], up: [0, 0, 1] },
      annotations: [],
    });
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.errors).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'camera.up', code: 'invalid-value' })]));
  });

  it.each([1e-320, 6e-153, 1e-40])('rejects a FOV whose projection/inverse are not Float32-finite or invertible (%s)', (fovDeg) => {
    for (const projection of ['perspective', 'orthographic'] as const) {
      for (const dimensions of [{ width: 1113, height: 857 }, { width: 1920, height: 720 }]) {
        const built = buildInspectionRecord({
          notebook: 'pair.py',
          modelRevision: SHA_A,
          camera: { ...cameraRecordOf(CAMERA), ...dimensions, fov_deg: fovDeg, projection },
          annotations: [],
        });
        expect(built.ok, `${projection} ${dimensions.width}x${dimensions.height}`).toBe(false);
        if (!built.ok) {
          expect(built.errors).toEqual(expect.arrayContaining([
            expect.objectContaining({ path: 'camera.fov_deg', code: 'invalid-value' }),
          ]));
        }
      }
    }
  });

  it('rejects a numerically collinear camera after normalization (the 0.02/0.05/0.03 vs 2/5/3 case)', () => {
    const built = buildInspectionRecord({
      notebook: 'pair.py',
      modelRevision: SHA_A,
      camera: {
        ...cameraRecordOf(CAMERA), position: [0.02, 0.05, 0.03], target: [0, 0, 0], up: [2, 5, 3],
      },
      annotations: [],
    });
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.errors).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'camera.up', code: 'invalid-value' })]));
  });

  it('omits runtime-only annotation fields from the JSON record', () => {
    const record = annotationRecordOf(item('a1'));
    expect(record).toEqual({
      id: 'a1', text: 'note a1', occurrenceKey: 'occ/root/shell', entityId: 'entity/shell/face/fa1', topologyToken: 'fa1',
      localCadPointMm: [1, 2, 3], label_offset_local_mm: [4, 5, 6], poseRevision: 2, anchor_world_mm_at_save: [11, 22, 33],
    });
  });
});

describe('anchor resolution', () => {
  it('resolves occurrenceKey on the current instance map even when the saved nodeId differs', () => {
    const record = recordValue();
    (record.annotations as Record<string, unknown>[])[0].nodeId = 'node/old/reload';
    const parsed = recordOf(record);
    const source: AnchorSource = {
      nodeIdForOccurrence: () => 'node/new/after-reload',
      nodeOccurrence: (nodeId) => nodeId === 'node/new/after-reload'
        ? { occurrenceKey: 'occ/root/shell', definitionBindingKey: 'def/shell@sha' }
        : null,
    };
    const result = resolveAnnotationRecords(parsed.annotations, source, {
      bindingId: STATE.bindingId, modelRevision: SHA_A, poseRevision: 11,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.items[0]).toMatchObject({
      id: 'a1', nodeId: 'node/new/after-reload', occurrenceKey: 'occ/root/shell',
      definitionBindingKey: 'def/shell@sha', bindingId: STATE.bindingId, modelRevision: SHA_A, poseRevision: 11,
    });
  });

  it('falls back to nodeId for a record without occurrenceKey', () => {
    const record = recordValue();
    delete (record.annotations as Record<string, unknown>[])[0].occurrenceKey;
    (record.annotations as Record<string, unknown>[])[0].nodeId = 'node/root/shell';
    const result = resolveAnnotationRecords(recordOf(record).annotations, anchorSource(), {
      bindingId: STATE.bindingId, modelRevision: SHA_A,
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.items[0]).toMatchObject({ occurrenceKey: 'occ/root/shell', nodeId: 'node/root/shell' });
  });

  it('collects every unresolvable anchor in file order and returns no partial list', () => {
    const base = recordValue().annotations as Record<string, unknown>[];
    const record = recordValue({
      annotations: [
        { ...base[0], id: 'ok' },
        { ...base[0], id: 'bad-1', occurrenceKey: 'occ/root/gone' },
        { ...base[0], id: 'bad-2', occurrenceKey: 'occ/root/also-gone' },
      ],
    });
    const result = resolveAnnotationRecords(recordOf(record).annotations, anchorSource(), {
      bindingId: STATE.bindingId, modelRevision: SHA_A,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toEqual([
      { index: 1, id: 'bad-1', problem: 'occurrence', value: 'occ/root/gone' },
      { index: 2, id: 'bad-2', problem: 'occurrence', value: 'occ/root/also-gone' },
    ]);
  });
});

describe('import coordinator', () => {
  it('assigns increasing ids and makes a newer operation invalidate the older writer', () => {
    const coordinator = new InspectionImportCoordinator();
    const first = coordinator.begin('binding-a');
    expect(coordinator.isCurrent(first, 'binding-a')).toBe(true);
    const second = coordinator.begin('binding-a');
    expect(second.id).toBe(first.id + 1);
    expect(coordinator.isLatest(first)).toBe(false);
    expect(coordinator.isCurrent(first, 'binding-a')).toBe(false);
    expect(coordinator.isCurrent(second, 'binding-a')).toBe(true);
    expect(coordinator.isCurrent(second, 'binding-b')).toBe(false);
    expect(coordinator.isCurrent(second, null)).toBe(false);
  });

  it('builds a binding key that changes on a same-version rebind', () => {
    expect(previewBindingKey(STATE)).not.toBe(previewBindingKey(OTHER_BINDING_STATE));
  });
});

describe('instance mapping and note binding checks', () => {
  it('flags missing, duplicate and non-reversible instance mappings', () => {
    const source: AnchorSource = {
      nodeIdForOccurrence: (key) => (key === 'occ/a' ? 'node/a' : key === 'occ/b' ? 'node/b' : null),
      nodeOccurrence: (nodeId) => {
        if (nodeId === 'node/a') return { occurrenceKey: 'occ/a', definitionBindingKey: 'def/a' };
        if (nodeId === 'node/b') return { occurrenceKey: 'occ/a', definitionBindingKey: 'def/a' }; // duplicate
        if (nodeId === 'node/c') return { occurrenceKey: 'occ/c', definitionBindingKey: 'def/c' }; // reverse missing
        return null; // node/d unmapped
      },
    };
    expect(incompleteInstanceMappings([{ node_id: 'node/a' }], source)).toEqual([]);
    const emptyDefinition: AnchorSource = {
      nodeIdForOccurrence: (key) => (key === 'occ/a' ? 'node/a' : null),
      nodeOccurrence: () => ({ occurrenceKey: 'occ/a', definitionBindingKey: '' }),
    };
    expect(incompleteInstanceMappings([{ node_id: 'node/a' }], emptyDefinition)).toEqual(['node/a']);
    const noDefinition: AnchorSource = {
      nodeIdForOccurrence: () => 'node/a',
      nodeOccurrence: () => ({ occurrenceKey: 'occ/a' }),
    };
    expect(incompleteInstanceMappings([{ node_id: 'node/a' }], noDefinition)).toEqual(['node/a']);
    expect(incompleteInstanceMappings([
      { node_id: 'node/a' }, { node_id: 'node/b' }, { node_id: 'node/c' }, { node_id: 'node/d' },
    ], source)).toEqual(['node/b', 'node/c', 'node/d']);
  });

  it('refuses an old pending note instead of re-stamping it with the new version', () => {
    const source: AnchorSource = {
      nodeIdForOccurrence: () => 'node/new',
      nodeOccurrence: () => ({ occurrenceKey: 'occ/root/shell', definitionBindingKey: 'def/shell@new-geometry' }),
    };
    const old = item('old', {
      nodeId: 'node/old', bindingId: 'old-binding', definitionBindingKey: 'def/shell@old-geometry',
    });
    const problems = annotationMappingProblems([old], source, {
      bindingId: STATE.bindingId,
      gateAllowed: true,
      revision: { status: 'verified', modelRevision: SHA_B },
    });
    expect(problems).toEqual([{ index: 0, id: 'old', problem: 'binding', value: 'old-binding' }]);
  });

  it('allows a current note and a safely restored note with the same definition binding', () => {
    const source = anchorSource();
    const current = item('current', { bindingId: STATE.bindingId });
    const restored = item('restored', {
      bindingId: 'old-binding', nodeId: 'node/old', definitionBindingKey: 'def/shell@sha', modelRevision: SHA_A,
    });
    expect(annotationMappingProblems([current, restored], source, {
      bindingId: STATE.bindingId, gateAllowed: true, revision: { status: 'verified', modelRevision: SHA_A },
    })).toEqual([]);
    // Once the revision differs, the old note is model-changed and must not be saved as the new version.
    expect(annotationMappingProblems([restored], source, {
      bindingId: STATE.bindingId, gateAllowed: true, revision: { status: 'verified', modelRevision: SHA_B },
    })).toEqual([{ index: 0, id: 'restored', problem: 'binding', value: 'old-binding' }]);
  });
});

describe('import transaction', () => {
  it('validates and commits a valid record once, in the expected transaction steps', async () => {
    const coordinator = new InspectionImportCoordinator();
    const { hooks, apply, snapshot, rollback, loadRevision } = importHooks();
    const outcome = await performInspectionImport(JSON.stringify(recordValue()), coordinator, hooks);
    expect(outcome.kind).toBe('imported');
    if (outcome.kind !== 'imported') return;
    expect(outcome.plan.annotations).toHaveLength(1);
    expect(outcome.plan.annotations[0]).toMatchObject({
      id: 'a1', occurrenceKey: 'occ/root/shell', nodeId: 'node/root/shell',
      localCadPointMm: [1, 2, 3], label_offset_local_mm: [4, 5, 6], bindingId: STATE.bindingId, modelRevision: SHA_A,
    });
    expect(loadRevision).toHaveBeenCalledOnce();
    expect(snapshot).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledOnce();
    expect(rollback).not.toHaveBeenCalled();
  });

  it('leaves tools and state untouched for invalid structure, duplicate IDs, bad camera and legacy revision', async () => {
    const cases = [
      ['broken JSON', '{'],
      ['duplicate id', JSON.stringify(recordValue({
        annotations: [recordValue().annotations && (recordValue().annotations as unknown[])[0], (recordValue().annotations as unknown[])[0]],
      }))],
      ['collinear camera', JSON.stringify(recordValue({
        camera: { ...(recordValue().camera as object), position: [0, 0, 5], target: [0, 0, 0], up: [0, 0, 1] },
      }))],
      ['normalized collinear camera', JSON.stringify(recordValue({
        camera: { ...(recordValue().camera as object), position: [0.02, 0.05, 0.03], target: [0, 0, 0], up: [2, 5, 3] },
      }))],
      ['subnormal fov projection', JSON.stringify(recordValue({
        camera: { ...(recordValue().camera as object), fov_deg: 1e-320 },
      }))],
      ['subnormal fov orthographic', JSON.stringify(recordValue({
        camera: { ...(recordValue().camera as object), fov_deg: 1e-320, projection: 'orthographic' },
      }))],
      ['legacy only', JSON.stringify(recordValue({
        model: { notebook: 'pair.py', previewSignature: SHA_B },
      }))],
    ] as const;
    for (const [label, text] of cases) {
      const coordinator = new InspectionImportCoordinator();
      const { hooks, apply, snapshot, rollback } = importHooks();
      const outcome = await performInspectionImport(text, coordinator, hooks);
      expect(outcome.kind, label).toMatch(/invalid-record|rejected-version/);
      expect(apply, label).not.toHaveBeenCalled();
      expect(snapshot, label).not.toHaveBeenCalled();
      expect(rollback, label).not.toHaveBeenCalled();
    }
  });

  it('rejects a different revision and an unverifiable current model before resolving anchors or touching the view', async () => {
    const coordinator = new InspectionImportCoordinator();
    const mismatch = importHooks({
      loadRevision: async () => ({ ok: true, revision: { ...VERIFIED, modelRevision: SHA_B } }),
    });
    const mismatchOutcome = await performInspectionImport(JSON.stringify(recordValue()), coordinator, mismatch.hooks);
    expect(mismatchOutcome.kind).toBe('version-mismatch');
    expect(mismatch.apply).not.toHaveBeenCalled();

    const unverifiable = importHooks({
      loadRevision: async () => ({
        ok: true,
        revision: {
          status: 'unverifiable', modelRevision: null,
          problems: [{ code: 'dynamic-import', message: 'computed import' }], wire: null,
        },
      }),
    });
    const unverifiableOutcome = await performInspectionImport(JSON.stringify(recordValue()), coordinator, unverifiable.hooks);
    expect(unverifiableOutcome).toMatchObject({ kind: 'unverifiable', problems: [{ code: 'dynamic-import', message: 'computed import' }] });
    expect(unverifiable.apply).not.toHaveBeenCalled();

    // A legacy-only file is still refused at the formal entry when the current model cannot be verified.
    const legacy = importHooks({
      loadRevision: async () => ({
        ok: true,
        revision: { status: 'unverifiable', modelRevision: null, problems: [{ code: 'no-product', message: 'no product' }], wire: null },
      }),
    });
    const legacyOutcome = await performInspectionImport(
      JSON.stringify(recordValue({ model: { notebook: 'pair.py', previewSignature: SHA_B } })),
      coordinator,
      legacy.hooks,
    );
    expect(legacyOutcome).toMatchObject({ kind: 'rejected-version', verdict: { verdict: 'legacy-signature' } });
    expect(legacy.apply).not.toHaveBeenCalled();
  });

  it('rejects a camera whose projection is only unusable in the actual receiving viewport', async () => {
    const coordinator = new InspectionImportCoordinator();
    const base = recordOf();
    const camera = { ...base.camera, fov_deg: 5e-37, width: 800, height: 600 };
    const { hooks, apply, snapshot, rollback } = importHooks({
      parse: () => ({ ok: true, value: { ...base, camera } }),
      viewportSize: () => ({ width: 1, height: 1000 }),
    });
    const outcome = await performInspectionImport('{}', coordinator, hooks);
    expect(outcome).toMatchObject({ kind: 'invalid-record', errors: [{ path: 'camera.fov_deg' }] });
    expect(apply).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
  });

  it('rejects an orthographic camera whose controller-clamped projection overflows', async () => {
    const coordinator = new InspectionImportCoordinator();
    const base = recordOf();
    const camera = {
      ...base.camera,
      position: [0, 0, 0.125],
      target: [0, 0, 0],
      up: [0, 1, 0],
      fov_deg: 4e-36,
      projection: 'orthographic',
      width: 1113,
      height: 857,
    };
    const { hooks, apply, snapshot, rollback } = importHooks({
      parse: () => ({ ok: true, value: { ...base, camera } }),
      distanceClamp: () => ({ min: 0.001, max: 0.04 }),
    });
    const outcome = await performInspectionImport('{}', coordinator, hooks);
    expect(outcome).toMatchObject({ kind: 'invalid-record', errors: [{ path: 'camera.fov_deg' }] });
    expect(apply).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
  });

  // The saved eye is distinct, but adding the trackball's 39 mm maximum distance to 6e14 m rounds it away.
  const distantCamera: CameraState = {
    position: [0.003, 0, 0.0023], target: [6e14, 0, 0.0023], up: [0, 0, 1],
    fov_deg: 36, projection: 'perspective', width: 1113, height: 857,
  };
  const pairClamp = { min: 0.0006557438835763618, max: 0.03934463301458171 };

  it.each(['perspective', 'orthographic'])('rejects %s projection when the clamped eye collapses onto its target', async (projection) => {
    const text = JSON.stringify(recordValue({ camera: { ...distantCamera, projection } }));
    expect(parseInspectionRecordJson(text).ok).toBe(true);
    const { hooks, loadRevision, snapshot, apply } = importHooks({ distanceClamp: () => pairClamp });
    const outcome = await performInspectionImport(text, new InspectionImportCoordinator(), hooks);
    expect(outcome).toMatchObject({ kind: 'invalid-record', errors: [{ path: 'camera.target' }] });
    expect(loadRevision).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('rechecks the target when the distance bounds change during revision verification', async () => {
    const text = JSON.stringify(recordValue({ camera: distantCamera }));
    let clamp: typeof pairClamp | null = null;
    const { hooks, snapshot, apply } = importHooks({
      distanceClamp: () => clamp,
      loadRevision: async () => { clamp = pairClamp; return { ok: true, revision: VERIFIED }; },
      projectionWorldPoints: () => [[0, 0, 0]],
    });
    const outcome = await performInspectionImport(text, new InspectionImportCoordinator(), hooks);
    expect(outcome).toMatchObject({ kind: 'invalid-record', errors: [{ path: 'camera.target' }] });
    expect(snapshot).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('rejects a clamped sightline that rounds into the up direction', async () => {
    const camera = { ...distantCamera, position: [0, 0, 6e14], target: [6e14, 0, 0] };
    const text = JSON.stringify(recordValue({ camera }));
    expect(parseInspectionRecordJson(text).ok).toBe(true);
    const { hooks, apply } = importHooks({ distanceClamp: () => pairClamp });
    const outcome = await performInspectionImport(text, new InspectionImportCoordinator(), hooks);
    expect(outcome).toMatchObject({ kind: 'invalid-record', errors: [{ path: 'camera.target' }] });
    expect(apply).not.toHaveBeenCalled();
  });

  it('rejects a camera whose projected anchor coordinates overflow the renderer precision', async () => {
    const coordinator = new InspectionImportCoordinator();
    const base = recordOf();
    const camera = {
      ...base.camera,
      position: [0, 0, 5],
      target: [0, 0, 0],
      up: [0, 1, 0],
      fov_deg: 1e-36,
      projection: 'perspective',
      width: 800,
      height: 600,
    };
    const { hooks, apply, snapshot, rollback } = importHooks({
      parse: () => ({ ok: true, value: { ...base, camera } }),
      projectionWorldPoints: () => [[0.1, 0, 0]],
    });
    const outcome = await performInspectionImport('{}', coordinator, hooks);
    expect(outcome).toMatchObject({ kind: 'invalid-record', errors: [{ path: 'camera.fov_deg' }] });
    expect(apply).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
  });

  it('lists all invalid anchors in order and applies none of them', async () => {
    const coordinator = new InspectionImportCoordinator();
    const { hooks, apply, snapshot, rollback } = importHooks();
    const base = recordValue().annotations as Record<string, unknown>[];
    const text = JSON.stringify(recordValue({
      annotations: [
        { ...base[0], id: 'ok' },
        { ...base[0], id: 'miss-1', occurrenceKey: 'occ/root/missing-one' },
        { ...base[0], id: 'miss-2', occurrenceKey: 'occ/root/missing-two' },
      ],
    }));
    const outcome = await performInspectionImport(text, coordinator, hooks);
    expect(outcome).toMatchObject({
      kind: 'anchors-unresolved',
      problems: [
        { index: 1, id: 'miss-1', problem: 'occurrence', value: 'occ/root/missing-one' },
        { index: 2, id: 'miss-2', problem: 'occurrence', value: 'occ/root/missing-two' },
      ],
    });
    expect(apply).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
  });

  it('exits before any animation cleanup or commit when a same-version rebind or gate loss happens while preparing', async () => {
    for (const after of [openGate(OTHER_BINDING_STATE), { allowed: false, reason: 'binding' } as const]) {
      const coordinator = new InspectionImportCoordinator();
      let gate: InspectionGate = openGate();
      const { hooks, apply, snapshot, rollback } = importHooks({
        gate: () => gate,
        loadRevision: async () => {
          gate = after;
          return { ok: true, revision: VERIFIED };
        },
      });
      const outcome = await performInspectionImport(JSON.stringify(recordValue()), coordinator, hooks);
      expect(outcome).toMatchObject({ kind: 'stale-before-commit', reason: 'binding' });
      expect(apply).not.toHaveBeenCalled();
      expect(snapshot).not.toHaveBeenCalled();
      expect(rollback).not.toHaveBeenCalled();
    }
  });

  it('ends an import before reading the file when the live instance mapping is incomplete', async () => {
    const coordinator = new InspectionImportCoordinator();
    const read = vi.fn(() => '{}');
    const { hooks, apply, loadRevision } = importHooks({ instanceMappingReady: () => false });
    const outcome = await performInspectionImport(read, coordinator, hooks);
    expect(outcome).toMatchObject({ kind: 'not-ready', reason: 'mapping' });
    expect(read).not.toHaveBeenCalled();
    expect(loadRevision).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('cancels an import whose connection/state token was invalidated during preparation, even if the same binding returns', async () => {
    const coordinator = new InspectionImportCoordinator();
    let token = 1;
    const { hooks, apply, snapshot, rollback } = importHooks({
      invalidationToken: () => token,
      loadRevision: async () => {
        token += 1; // disconnect + reconnect replaying the same binding
        return { ok: true, revision: VERIFIED };
      },
    });
    const outcome = await performInspectionImport(JSON.stringify(recordValue()), coordinator, hooks);
    expect(outcome).toMatchObject({ kind: 'stale-before-commit', reason: 'invalidated' });
    expect(apply).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
  });

  it('stops when the pre-commit mapping/version recheck rejects the plan', async () => {
    const coordinator = new InspectionImportCoordinator();
    const { hooks, apply, snapshot } = importHooks({ recheck: () => 'mapping' });
    const outcome = await performInspectionImport(JSON.stringify(recordValue()), coordinator, hooks);
    expect(outcome).toMatchObject({ kind: 'stale-before-commit', reason: 'mapping' });
    expect(apply).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
  });

  it('serialises concurrent imports and lets the newer import supersede the older revision wait', async () => {
    const coordinator = new InspectionImportCoordinator();
    const slow = deferred<RevisionLoadResult>();
    const first = importHooks({ loadRevision: () => slow.promise });
    const second = importHooks({
      loadRevision: async () => ({ ok: true, revision: { ...VERIFIED, modelRevision: SHA_A } }),
    });
    const firstPromise = performInspectionImport(JSON.stringify(recordValue()), coordinator, first.hooks);
    const secondOutcome = await performInspectionImport(JSON.stringify(recordValue()), coordinator, second.hooks);
    expect(secondOutcome.kind).toBe('imported');
    expect(second.apply).toHaveBeenCalledOnce();

    slow.resolve({ ok: true, revision: VERIFIED });
    const firstOutcome = await firstPromise;
    expect(firstOutcome.kind).toBe('superseded');
    expect(first.apply).not.toHaveBeenCalled();
    expect(first.snapshot).not.toHaveBeenCalled();
    expect(first.rollback).not.toHaveBeenCalled();
    expect(second.apply).toHaveBeenCalledOnce();
  });

  it('rolls back a commit fault only while the operation still owns the binding and latest id', async () => {
    const coordinator = new InspectionImportCoordinator();
    const failed = importHooks({
      apply: () => { throw new Error('camera fault'); },
    });
    const rolled = await performInspectionImport(JSON.stringify(recordValue()), coordinator, failed.hooks);
    expect(rolled).toMatchObject({ kind: 'commit-failed', rolledBack: true, message: 'camera fault' });
    expect(failed.rollback).toHaveBeenCalledOnce();

    const superseded = importHooks({
      apply: () => {
        // A newer import starts before this commit's failure surfaces.
        coordinator.begin(previewBindingKey(STATE));
        throw new Error('late fault');
      },
    });
    const late = await performInspectionImport(JSON.stringify(recordValue()), coordinator, superseded.hooks);
    expect(late).toMatchObject({ kind: 'commit-failed', rolledBack: false });
    expect(superseded.rollback).not.toHaveBeenCalled();
  });

  it('does not roll back when the binding changes during a failed commit', async () => {
    const coordinator = new InspectionImportCoordinator();
    let gate: InspectionGate = openGate();
    const faults = importHooks({
      gate: () => gate,
      apply: () => {
        gate = openGate(OTHER_BINDING_STATE);
        throw new Error('fault after rebind');
      },
    });
    const outcome = await performInspectionImport(JSON.stringify(recordValue()), coordinator, faults.hooks);
    expect(outcome).toMatchObject({ kind: 'commit-failed', rolledBack: false });
    expect(faults.rollback).not.toHaveBeenCalled();
  });
});

describe('save transaction', () => {
  function saveHooks(overrides: Partial<SaveHooks> = {}) {
    const loadRevision = vi.fn(async (): Promise<RevisionLoadResult> => ({ ok: true, revision: VERIFIED }));
    const hooks: SaveHooks = {
      notebook: 'pair.py',
      gate: () => openGate(),
      loadRevision,
      annotations: () => [item('a1'), item('a2', { text: 'clipped hidden note' })],
      camera: () => CAMERA,
      resolveMapping: () => [],
      ...overrides,
    };
    return { hooks, loadRevision };
  }

  it.each([
    ['disconnected', { allowed: false, reason: 'disconnected' } as const],
    ['no-state', { allowed: false, reason: 'no-state' } as const],
    ['publish', { allowed: false, reason: 'publish' } as const],
    ['binding', { allowed: false, reason: 'binding' } as const],
    ['viewport', { allowed: false, reason: 'viewport' } as const],
  ])('ends without a revision request when the gate is closed (%s)', async (reason, gate) => {
    const { hooks, loadRevision } = saveHooks({ gate: () => gate });
    expect(await performInspectionSave(hooks)).toEqual({ kind: 'not-ready', reason });
    expect(loadRevision).not.toHaveBeenCalled();
  });

  it('ends before the revision request when current annotations cannot be mapped', async () => {
    const { hooks, loadRevision } = saveHooks({
      resolveMapping: () => [{ index: 0, id: 'a1', problem: 'occurrence', value: 'occ/root/gone' }],
    });
    const outcome = await performInspectionSave(hooks);
    expect(outcome).toMatchObject({ kind: 'mapping-incomplete', problems: [{ id: 'a1' }] });
    expect(loadRevision).not.toHaveBeenCalled();
  });

  it('saves all annotations with verified revision and binding', async () => {
    const { hooks } = saveHooks();
    const outcome = await performInspectionSave(hooks);
    expect(outcome.kind).toBe('saved');
    if (outcome.kind !== 'saved') return;
    expect(outcome.record.model).toEqual({ notebook: 'pair.py', modelRevision: SHA_A, bindingId: STATE.bindingId });
    expect(outcome.record.annotations.map((entry) => entry.id)).toEqual(['a1', 'a2']);
    expect(outcome.record.camera).toMatchObject({ fov_deg: 42, projection: 'perspective', width: 800, height: 600 });
    const parsed = parseInspectionRecordJson(outcome.json);
    expect(parsed.ok).toBe(true);
  });

  it('reports an unverifiable revision with its reasons and saves nothing', async () => {
    const { hooks } = saveHooks({
      loadRevision: async () => ({
        ok: true,
        revision: {
          status: 'unverifiable', modelRevision: null,
          problems: [{ code: 'undeclared', message: 'the run depended on an undeclared file', file: 'helper.py' }],
          wire: null,
        },
      }),
    });
    expect(await performInspectionSave(hooks)).toMatchObject({
      kind: 'unverifiable',
      problems: [{ code: 'undeclared', file: 'helper.py' }],
    });
  });

  it('does not save when the binding changes during the revision request', async () => {
    let gate: InspectionGate = openGate();
    const { hooks } = saveHooks({
      gate: () => gate,
      loadRevision: async () => {
        gate = openGate(OTHER_BINDING_STATE);
        return { ok: true, revision: VERIFIED };
      },
    });
    expect(await performInspectionSave(hooks)).toEqual({ kind: 'stale', reason: 'binding' });
  });

  it('cancels a save whose connection/state token was invalidated during the revision request', async () => {
    let token = 1;
    const { hooks } = saveHooks({
      invalidationToken: () => token,
      loadRevision: async () => {
        token += 1;
        return { ok: true, revision: VERIFIED };
      },
    });
    expect(await performInspectionSave(hooks)).toEqual({ kind: 'stale', reason: 'invalidated' });
  });

  it('maps a revision server stale/not-ready refusal to a manual retry prompt', async () => {
    const { hooks } = saveHooks({
      loadRevision: async () => ({ ok: false, code: 'stale_model', message: 'parameters changed', status: 409 }),
    });
    expect(await performInspectionSave(hooks)).toEqual({ kind: 'not-ready', reason: 'stale_model', message: 'parameters changed' });
  });

  it('ends before the revision request when any live instance mapping is incomplete', async () => {
    const { hooks, loadRevision } = saveHooks({ instanceMappingReady: () => false });
    expect(await performInspectionSave(hooks)).toEqual({ kind: 'not-ready', reason: 'mapping' });
    expect(loadRevision).not.toHaveBeenCalled();
  });

  it('uses the current displayed world anchor and pose revision when re-saving after a reset', async () => {
    const { hooks } = saveHooks({
      anchorWorldMm: (entry) => (entry.id === 'a1' ? [10.0147, 0.5, -1.8287] : null),
      poseRevision: () => 12,
    });
    const outcome = await performInspectionSave(hooks);
    expect(outcome.kind).toBe('saved');
    if (outcome.kind !== 'saved') return;
    expect(outcome.record.annotations[0].anchor_world_mm_at_save).toEqual([10.0147, 0.5, -1.8287]);
    expect(outcome.record.annotations[0].poseRevision).toBe(12);
    expect(outcome.record.annotations[1].anchor_world_mm_at_save).toEqual([11, 22, 33]);
    expect(outcome.record.annotations[1].poseRevision).toBe(12);
  });

  it('rejects an invalid camera at the commit point without producing a record', async () => {
    const { hooks } = saveHooks({ camera: () => ({ ...CAMERA, position: [0, 0, 5], target: [0, 0, 0], up: [0, 0, 1] }) });
    const outcome = await performInspectionSave(hooks);
    expect(outcome.kind).toBe('invalid-record');
  });
});

describe('one-commit restore', () => {
  const plan: ImportPlan = {
    record: recordOf(),
    annotations: [item('a1', { bindingId: STATE.bindingId, modelRevision: SHA_A })],
    camera: recordValue().camera as never,
    modelRevision: SHA_A,
    bindingKey: previewBindingKey(STATE),
    state: STATE,
  };

  it('stops old animation, resets tools and measurement, then applies camera and all annotations once', () => {
    const calls: string[] = [];
    commitInspectionRestore(plan, {
      stopCameraAnimation: () => calls.push('stopCameraAnimation'),
      resetExplode: () => calls.push('resetExplode'),
      closeSection: () => calls.push('closeSection'),
      stopAnnotations: () => calls.push('stopAnnotations'),
      stopMeasurement: () => calls.push('stopMeasurement'),
      setCamera: (camera) => { calls.push('setCamera'); expect(camera).toBe(plan.camera); },
      setAnnotations: (annotations) => { calls.push('setAnnotations'); expect(annotations).toBe(plan.annotations); },
      requestFrame: () => calls.push('requestFrame'),
    });
    expect(calls).toEqual([
      'stopCameraAnimation', 'resetExplode', 'closeSection', 'stopAnnotations', 'stopMeasurement',
      'setCamera', 'setAnnotations', 'requestFrame',
    ]);
  });

  it('rechecks that every anchor still resolves on the live map', () => {
    expect(anchorsStillResolve(plan, anchorSource())).toBe(true);
    expect(anchorsStillResolve(plan, {
      nodeIdForOccurrence: () => null,
      nodeOccurrence: () => null,
    })).toBe(false);
  });
});
