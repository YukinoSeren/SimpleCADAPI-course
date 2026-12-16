import { describe, expect, it } from 'vitest';

import {
  INSPECTION_RECORD_SCHEMA,
  checkCompatRecordRevision,
  checkRecordRevision,
  parseInspectionRecord,
  parseInspectionRecordJson,
  previewSignatureOf,
  type CurrentModelRevision,
  type InspectionRecord,
  type ParseResult,
} from './inspection-record';
import type { PreviewNode } from './preview';

const SHA_A = `sha256:${'a'.repeat(64)}`;
const SHA_B = `sha256:${'b'.repeat(64)}`;
const SHA_C = `sha256:${'c'.repeat(64)}`;

function validRecord(): Record<string, unknown> {
  return {
    schema: INSPECTION_RECORD_SCHEMA,
    model: {
      notebook: 'examples/u_link_motor_mount/u_link_motor_mount.py',
      modelRevision: SHA_A,
      bindingId: 'binding-8',
      previewSignature: SHA_B,
    },
    camera: {
      position: [0, 0, 5],
      target: [0, 0, 0],
      up: [0, 1, 0],
      fov_deg: 42,
      projection: 'orthographic',
      width: 800,
      height: 600,
    },
    annotations: [
      {
        id: 'a1',
        text: '检查此孔',
        occurrenceKey: 'occ/root/upper',
        entityId: 'edge:3',
        topologyToken: 'circle-1',
        localCadPointMm: [12, 20, 30],
        label_offset_local_mm: [4, 0, 6],
        poseRevision: 0,
        anchor_world_mm_at_save: [12, 27, 41],
      },
      {
        id: 'a2',
        text: '注意倒角',
        nodeId: 'node/pair/lid',
        localCadPointMm: [1, 2, 3],
        label_offset_local_mm: [0, 4, 0],
        anchor_world_mm_at_save: [1, 2, 3],
      },
    ],
  };
}

function expectInvalid(result: ParseResult<InspectionRecord>, code: string, path: string) {
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.errors).toEqual(
    expect.arrayContaining([expect.objectContaining({ code, path })]),
  );
}

const verified = (revision: string = SHA_A): CurrentModelRevision => ({ status: 'verified', model_revision: revision });

const parsed = (value: unknown = validRecord()): InspectionRecord => {
  const result = parseInspectionRecord(value);
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.value;
};

describe('inspection record structure', () => {
  it('parses a complete formal record', () => {
    const value = parsed();
    expect(value.schema).toBe(INSPECTION_RECORD_SCHEMA);
    expect(value.model.modelRevision).toBe(SHA_A);
    expect(value.camera.projection).toBe('orthographic');
    expect(value.annotations).toHaveLength(2);
    expect(value.annotations[0].localCadPointMm).toEqual([12, 20, 30]);
    expect(value.annotations[1].nodeId).toBe('node/pair/lid');
  });

  it('parses a minimal record without optional fields', () => {
    const record = {
      schema: INSPECTION_RECORD_SCHEMA,
      model: { notebook: 'pair.py', modelRevision: SHA_A },
      camera: { position: [0, 0, 5], target: [0, 0, 0], up: [0, 1, 0], fov_deg: 42, width: 800, height: 600 },
      annotations: [
        {
          id: 'a1',
          text: '备注',
          occurrenceKey: 'occ/root/lid',
          localCadPointMm: [0, 0, 0],
          label_offset_local_mm: [0, 1, 0],
          anchor_world_mm_at_save: [0, 0, 0],
        },
      ],
    };

    const result = parseInspectionRecord(record);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.camera.projection).toBeUndefined();
      expect(result.value.annotations[0].text).toBe('备注');
    }
  });

  it('rejects broken JSON with a diagnostic instead of throwing', () => {
    const result = parseInspectionRecordJson('{ "schema": ');
    expectInvalid(result, 'invalid-json', '');
  });

  it('round-trips through JSON text', () => {
    const result = parseInspectionRecordJson(JSON.stringify(validRecord()));
    expect(result.ok).toBe(true);
  });

  it('rejects an unsupported or missing schema', () => {
    expectInvalid(parseInspectionRecord({ ...validRecord(), schema: 'sca-inspection-record-9' }), 'unsupported-schema', 'schema');
    const { schema: _schema, ...withoutSchema } = validRecord();
    expectInvalid(parseInspectionRecord(withoutSchema), 'missing-field', 'schema');
  });

  it('rejects a non-string schema without throwing, through both entry points', () => {
    const record = { ...validRecord(), schema: { toString: 0 } };
    expectInvalid(parseInspectionRecord(record), 'invalid-type', 'schema');
    expectInvalid(parseInspectionRecordJson(JSON.stringify(record)), 'invalid-type', 'schema');
  });

  it('rejects a non-object document', () => {
    expectInvalid(parseInspectionRecord([]), 'invalid-type', '');
    expectInvalid(parseInspectionRecord('text'), 'invalid-type', '');
  });

  it('reports a diagnostic for a sparse annotations array', () => {
    const annotations = new Array(1);
    expectInvalid(parseInspectionRecord({ ...validRecord(), annotations }), 'invalid-type', 'annotations[0]');
  });

  it.each([
    ['top level', { extra: true }, 'extra'],
    ['model', { model: { ...(validRecord().model as object), extra: true } }, 'model.extra'],
    ['camera', { camera: { ...(validRecord().camera as object), extra: true } }, 'camera.extra'],
    ['annotation', { annotations: [{ ...((validRecord().annotations as object[])[0]), extra: true }] }, 'annotations[0].extra'],
  ])('rejects unknown fields (%s)', (_label, patch, path) => {
    expectInvalid(parseInspectionRecord({ ...validRecord(), ...patch }), 'unknown-field', path);
  });

  it('rejects bad model fields', () => {
    expectInvalid(parseInspectionRecord({ ...validRecord(), model: { notebook: '' } }), 'invalid-value', 'model.notebook');
    expectInvalid(
      parseInspectionRecord({ ...validRecord(), model: { notebook: 'a.py', modelRevision: 'md5:abc' } }),
      'invalid-value',
      'model.modelRevision',
    );
    expectInvalid(
      parseInspectionRecord({ ...validRecord(), model: { notebook: 'a.py', previewSignature: 'sha256:xyz' } }),
      'invalid-value',
      'model.previewSignature',
    );
    expectInvalid(
      parseInspectionRecord({ ...validRecord(), model: { notebook: 'a.py', modelRevision: SHA_A, bindingId: '' } }),
      'invalid-value',
      'model.bindingId',
    );
  });
});

describe('inspection record camera validation', () => {
  const camera = (patch: Record<string, unknown>) => {
    const base = validRecord();
    return { ...base, camera: { ...(base.camera as object), ...patch } };
  };

  it.each([
    ['position length', { position: [0, 0] }, 'invalid-value', 'camera.position'],
    ['position NaN', { position: [0, Number.NaN, 0] }, 'invalid-number', 'camera.position[1]'],
    ['target Infinity', { target: [0, 0, Number.POSITIVE_INFINITY] }, 'invalid-number', 'camera.target[2]'],
    ['up zero vector', { up: [0, 0, 0] }, 'invalid-value', 'camera.up'],
    ['fov zero', { fov_deg: 0 }, 'out-of-range', 'camera.fov_deg'],
    ['fov 180', { fov_deg: 180 }, 'out-of-range', 'camera.fov_deg'],
    ['fov NaN', { fov_deg: Number.NaN }, 'invalid-number', 'camera.fov_deg'],
    ['projection value', { projection: 'isometric' }, 'invalid-value', 'camera.projection'],
    ['width zero', { width: 0 }, 'invalid-value', 'camera.width'],
    ['width fractional', { width: 800.5 }, 'invalid-value', 'camera.width'],
    ['height negative', { height: -1 }, 'invalid-value', 'camera.height'],
    ['missing fov', { fov_deg: undefined }, 'missing-field', 'camera.fov_deg'],
  ])('rejects %s', (_label, patch, code, path) => {
    expectInvalid(parseInspectionRecord(camera(patch)), code, path);
  });

  it.each(['perspective', 'orthographic'] as const)(
    'rejects a camera whose position coincides with its target (%s)',
    (projection) => {
      const record = camera({ position: [0, 0, 0], target: [0, 0, 0], up: [0, 1, 0], projection });
      expectInvalid(parseInspectionRecord(record), 'invalid-value', 'camera.position');
      expectInvalid(parseInspectionRecordJson(JSON.stringify(record)), 'invalid-value', 'camera.position');
    },
  );

  it.each([
    ['a distance that underflows to zero', [0, 0, 1e-300], [0, 0, 0]],
    ['a distance that overflows to infinity', [0, 0, 1e154], [0, 0, -1e154]],
  ])('rejects a camera whose eye-to-target distance is not finite and positive (%s)', (_label, position, target) => {
    const record = camera({ position, target, up: [0, 1, 0] });
    expectInvalid(parseInspectionRecord(record), 'invalid-value', 'camera.position');
    expectInvalid(parseInspectionRecordJson(JSON.stringify(record)), 'invalid-value', 'camera.position');
  });

  it.each([
    ['a tiny up vector', { up: [1e-300, 0, 0] }, 'invalid-value', 'camera.up'],
    ['a huge up vector', { up: [1e200, 0, 0] }, 'invalid-value', 'camera.up'],
    ['a huge position', { position: [1e308, 0, 0] }, 'invalid-value', 'camera.position'],
  ])('rejects %s that cannot be normalized or measured', (_label, patch, code, path) => {
    expectInvalid(parseInspectionRecord(camera(patch)), code, path);
  });
});

describe('inspection record annotation validation', () => {
  const annotation = (patch: Record<string, unknown>) => {
    const base = validRecord();
    return { ...base, annotations: [{ ...((base.annotations as object[])[0]), ...patch }] };
  };

  it.each([
    ['empty id', { id: '' }, 'invalid-value', 'annotations[0].id'],
    ['empty text', { text: '' }, 'invalid-value', 'annotations[0].text'],
    ['blank text', { text: '   ' }, 'invalid-value', 'annotations[0].text'],
    ['non-string text', { text: 3 }, 'invalid-type', 'annotations[0].text'],
    ['local anchor length', { localCadPointMm: [1, 2] }, 'invalid-value', 'annotations[0].localCadPointMm'],
    ['local anchor Infinity', { localCadPointMm: [1, 2, Number.POSITIVE_INFINITY] }, 'invalid-number', 'annotations[0].localCadPointMm[2]'],
    ['label offset missing', { label_offset_local_mm: undefined }, 'missing-field', 'annotations[0].label_offset_local_mm'],
    ['label offset NaN', { label_offset_local_mm: [0, Number.NaN, 0] }, 'invalid-number', 'annotations[0].label_offset_local_mm[1]'],
    ['world anchor missing', { anchor_world_mm_at_save: undefined }, 'missing-field', 'annotations[0].anchor_world_mm_at_save'],
    ['negative poseRevision', { poseRevision: -1 }, 'invalid-value', 'annotations[0].poseRevision'],
    ['fractional poseRevision', { poseRevision: 1.5 }, 'invalid-value', 'annotations[0].poseRevision'],
    ['empty occurrenceKey', { occurrenceKey: '' }, 'invalid-value', 'annotations[0].occurrenceKey'],
    ['empty entityId', { entityId: '' }, 'invalid-value', 'annotations[0].entityId'],
  ])('rejects %s', (_label, patch, code, path) => {
    expectInvalid(parseInspectionRecord(annotation(patch)), code, path);
  });

  it('requires occurrenceKey or nodeId', () => {
    expectInvalid(
      parseInspectionRecord(annotation({ occurrenceKey: undefined })),
      'missing-field',
      'annotations[0]',
    );
  });

  it('rejects duplicate annotation ids', () => {
    const base = validRecord();
    const first = (base.annotations as object[])[0];
    const result = parseInspectionRecord({ ...base, annotations: [first, { ...first }] });
    expectInvalid(result, 'duplicate-id', 'annotations[1].id');
  });
});

describe('formal record revision gate', () => {
  it('accepts a record saved against the same verified revision', () => {
    const verdict = checkRecordRevision(parsed(), verified(SHA_A));
    expect(verdict.verdict).toBe('same');
    expect(verdict.accepted).toBe(true);
  });

  it('rejects a record from a different revision', () => {
    const verdict = checkRecordRevision(parsed(), verified(SHA_C));
    expect(verdict.verdict).toBe('different');
    expect(verdict.accepted).toBe(false);
  });

  it('rejects when the current model cannot be verified', () => {
    const verdict = checkRecordRevision(parsed(), { status: 'unverifiable', model_revision: null });
    expect(verdict.verdict).toBe('unverifiable');
    expect(verdict.accepted).toBe(false);
  });

  it('rejects an unverifiable current model even if it carries a revision string', () => {
    const verdict = checkRecordRevision(parsed(), { status: 'unverifiable', model_revision: SHA_A });
    expect(verdict.verdict).toBe('unverifiable');
    expect(verdict.accepted).toBe(false);
  });

  it('rejects a verified status with an unknown revision format', () => {
    const verdict = checkRecordRevision(parsed(), { status: 'verified', model_revision: 'sha256:xyz' });
    expect(verdict.verdict).toBe('unverifiable');
    expect(verdict.accepted).toBe(false);
  });

  it('rejects a legacy record that only carries previewSignature', () => {
    const record = {
      ...validRecord(),
      model: { notebook: 'pair.py', previewSignature: SHA_B },
    };
    const verdict = checkRecordRevision(parsed(record), verified(SHA_A));
    expect(verdict.verdict).toBe('legacy-signature');
    expect(verdict.accepted).toBe(false);
  });

  it('rejects a record with neither modelRevision nor previewSignature as malformed', () => {
    const record = { ...validRecord(), model: { notebook: 'pair.py' } };
    const verdict = checkRecordRevision(parsed(record), verified(SHA_A));
    expect(verdict.verdict).toBe('malformed');
    expect(verdict.accepted).toBe(false);
  });

  it('rejects a malformed modelRevision', () => {
    const record = { ...validRecord(), model: { notebook: 'pair.py', modelRevision: 'md5:abc' } };
    const result = parseInspectionRecord(record);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0].path).toBe('model.modelRevision');
  });

  it('prefers modelRevision when a record carries both identifiers', () => {
    const verdict = checkRecordRevision(parsed(), verified(SHA_A));
    expect(verdict.verdict).toBe('same');
  });
});

function previewNode(nodeId: string, partKey: string, origin: [number, number, number] = [0, 0, 0]): PreviewNode {
  return {
    nodeId,
    partKey,
    definitionId: 'part',
    displayName: nodeId,
    transform: {
      origin,
      x_axis: [1, 0, 0],
      y_axis: [0, 1, 0],
      z_axis: [0, 0, 1],
    },
  };
}

describe('preview signature compatibility entry', () => {
  it('is stable for the same preview and independent of node order', async () => {
    const nodes = [previewNode('node/pair/lid', 'p1'), previewNode('node/pair/base', 'p2')];
    const first = await previewSignatureOf(nodes);
    const second = await previewSignatureOf([...nodes].reverse());

    expect(first).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(second).toBe(first);
  });

  it('changes when geometry content or placement changes', async () => {
    const base = await previewSignatureOf([previewNode('node/pair/lid', 'p1')]);
    const moved = await previewSignatureOf([previewNode('node/pair/lid', 'p1', [1, 0, 0])]);
    const reshaped = await previewSignatureOf([previewNode('node/pair/lid', 'p2')]);

    expect(moved).not.toBe(base);
    expect(reshaped).not.toBe(base);
  });

  it('accepts a legacy record through the compatibility entry when its signature matches', async () => {
    const nodes = [previewNode('node/pair/lid', 'p1')];
    const signature = await previewSignatureOf(nodes);
    const record = parsed({
      ...validRecord(),
      model: { notebook: 'pair.py', previewSignature: signature },
    });

    const verdict = checkCompatRecordRevision(record, signature);
    expect(verdict.verdict).toBe('same');
    expect(verdict.accepted).toBe(true);
  });

  it('rejects a legacy record whose preview changed', async () => {
    const signature = await previewSignatureOf([previewNode('node/pair/lid', 'p1')]);
    const record = parsed({
      ...validRecord(),
      model: { notebook: 'pair.py', previewSignature: SHA_B },
    });

    const verdict = checkCompatRecordRevision(record, signature);
    expect(verdict.verdict).toBe('different');
    expect(verdict.accepted).toBe(false);
  });

  it('rejects records without a usable previewSignature in the compatibility entry', () => {
    const noSignature = parsed({ ...validRecord(), model: { notebook: 'pair.py' } });
    expect(checkCompatRecordRevision(noSignature, SHA_B).verdict).toBe('malformed');
  });
});
