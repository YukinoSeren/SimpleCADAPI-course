/** Inspection records (`sca-inspection-record-1`): the saved camera, annotations and model identity.
 *
 * This module owns JSON parsing, structure validation and the version gate.  Formal imports use the stable
 * `modelRevision` of E-02b (`checkRecordRevision`, the same verdicts as the server's `check_record_revision`): a
 * record that only carries the old `previewSignature` is refused there.  That legacy signature is read only through
 * the independent compatibility entry (`checkCompatRecordRevision`).  Formal save/import transactions and the
 * viewport restore itself belong to IA-05.
 *
 * Diagnostics name the failing path (for example `camera.fov_deg` or `annotations[1].localCadPointMm`), so a bad
 * file can be reported without guessing which field was wrong. */

import type { PreviewNode } from './preview';
import { cameraProjectionUsable } from './annotation-anchor';

export const INSPECTION_RECORD_SCHEMA = 'sca-inspection-record-1';

const SHA256 = /^sha256:[0-9a-f]{64}$/;

export type Vec3 = readonly [number, number, number];
export type CameraProjection = 'perspective' | 'orthographic';

export type InspectionRecordModel = {
  readonly notebook: string;
  readonly modelRevision?: string;
  readonly bindingId?: string;
  readonly previewSignature?: string;
};

export type InspectionRecordCamera = {
  readonly position: Vec3;
  readonly target: Vec3;
  readonly up: Vec3;
  readonly fov_deg: number;
  /** Absent: perspective (the IA-03 rule for records saved before the field existed). */
  readonly projection?: CameraProjection;
  readonly width: number;
  readonly height: number;
};

export type AnnotationRecord = {
  readonly id: string;
  readonly text: string;
  readonly occurrenceKey?: string;
  /** Compatibility anchor for previews without v2 occurrence keys. */
  readonly nodeId?: string;
  readonly entityId?: string;
  readonly topologyToken?: string;
  readonly localCadPointMm: Vec3;
  readonly label_offset_local_mm: Vec3;
  readonly poseRevision?: number;
  /** World point at save time (CAD mm), kept for diagnostics. */
  readonly anchor_world_mm_at_save: Vec3;
};

export type InspectionRecord = {
  readonly schema: typeof INSPECTION_RECORD_SCHEMA;
  readonly model: InspectionRecordModel;
  readonly camera: InspectionRecordCamera;
  readonly annotations: readonly AnnotationRecord[];
};

export type InspectionDiagnostic = {
  readonly code: string;
  readonly path: string;
  readonly message: string;
};

export type ParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errors: readonly InspectionDiagnostic[] };

export type RecordVerdictName = 'same' | 'different' | 'unverifiable' | 'legacy-signature' | 'malformed';

export type RecordVerdict = {
  readonly verdict: RecordVerdictName;
  readonly accepted: boolean;
  readonly message: string;
};

/** The verified revision the current model reports (the wire form of E-02b's `ModelRevision`). */
export type CurrentModelRevision = {
  readonly status: 'verified' | 'unverifiable';
  readonly model_revision?: string | null;
  readonly problems?: readonly unknown[];
};

// -- diagnostics and readers -------------------------------------------------------------------

type Issues = InspectionDiagnostic[];

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const join = (path: string, key: string): string => (path ? `${path}.${key}` : key);
const at = (path: string, index: number): string => `${path}[${index}]`;

function add(issues: Issues, code: string, path: string, message: string): void {
  issues.push({ code, path, message });
}

function checkKeys(
  value: unknown,
  path: string,
  required: readonly string[],
  optional: readonly string[],
  issues: Issues,
): value is Record<string, unknown> {
  if (!isObject(value)) {
    add(issues, 'invalid-type', path, `${path || 'the record'} must be an object`);
    return false;
  }
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) {
      add(issues, 'unknown-field', join(path, key), `unknown field ${JSON.stringify(key)}`);
    }
  }
  for (const key of required) {
    if (value[key] === undefined) add(issues, 'missing-field', join(path, key), `missing field ${JSON.stringify(key)}`);
  }
  return true;
}

function readString(value: unknown, path: string, issues: Issues, nonEmpty: boolean): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    add(issues, 'invalid-type', path, `${path} must be a string`);
    return undefined;
  }
  if (nonEmpty && value.length === 0) {
    add(issues, 'invalid-value', path, `${path} must not be empty`);
    return undefined;
  }
  return value;
}

function readDigest(value: unknown, path: string, issues: Issues): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    add(issues, 'invalid-type', path, `${path} must be a string`);
    return undefined;
  }
  if (!SHA256.test(value)) {
    add(issues, 'invalid-value', path, `${path} must be a sha256:<64 hex> digest`);
    return undefined;
  }
  return value;
}

function readVec3(value: unknown, path: string, issues: Issues): Vec3 | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length !== 3) {
    add(issues, 'invalid-value', path, `${path} must be an array of three numbers`);
    return undefined;
  }
  let ok = true;
  const components: number[] = [];
  for (let index = 0; index < 3; index++) {
    const item: unknown = value[index];
    if (typeof item !== 'number') {
      add(issues, 'invalid-type', at(path, index), `${at(path, index)} must be a number`);
      ok = false;
      continue;
    }
    if (!Number.isFinite(item)) {
      add(issues, 'invalid-number', at(path, index), `${at(path, index)} must be finite`);
      ok = false;
      continue;
    }
    components.push(item);
  }
  return ok ? Object.freeze([components[0], components[1], components[2]] as const) : undefined;
}

function readNumber(value: unknown, path: string, issues: Issues): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number') {
    add(issues, 'invalid-type', path, `${path} must be a number`);
    return undefined;
  }
  if (!Number.isFinite(value)) {
    add(issues, 'invalid-number', path, `${path} must be finite`);
    return undefined;
  }
  return value;
}

function readPositiveInteger(value: unknown, path: string, issues: Issues): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number') {
    add(issues, 'invalid-type', path, `${path} must be a number`);
    return undefined;
  }
  if (!Number.isFinite(value)) {
    add(issues, 'invalid-number', path, `${path} must be finite`);
    return undefined;
  }
  if (!Number.isSafeInteger(value) || value <= 0) {
    add(issues, 'invalid-value', path, `${path} must be a positive integer`);
    return undefined;
  }
  return value;
}

function readProjection(value: unknown, path: string, issues: Issues): CameraProjection | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    add(issues, 'invalid-type', path, `${path} must be a string`);
    return undefined;
  }
  if (value !== 'perspective' && value !== 'orthographic') {
    add(issues, 'invalid-value', path, `${path} must be "perspective" or "orthographic"`);
    return undefined;
  }
  return value;
}

function readPoseRevision(value: unknown, path: string, issues: Issues): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number') {
    add(issues, 'invalid-type', path, `${path} must be a number`);
    return undefined;
  }
  if (!Number.isFinite(value)) {
    add(issues, 'invalid-number', path, `${path} must be finite`);
    return undefined;
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    add(issues, 'invalid-value', path, `${path} must be a non-negative integer`);
    return undefined;
  }
  return value;
}

// -- structure validation ----------------------------------------------------------------------

function validateModel(value: unknown, issues: Issues): InspectionRecordModel | null {
  if (!checkKeys(value, 'model', ['notebook'], ['modelRevision', 'bindingId', 'previewSignature'], issues)) return null;
  const v = value;
  const notebook = readString(v.notebook, 'model.notebook', issues, true);
  const modelRevision = readDigest(v.modelRevision, 'model.modelRevision', issues);
  const bindingId = readString(v.bindingId, 'model.bindingId', issues, true);
  const previewSignature = readDigest(v.previewSignature, 'model.previewSignature', issues);

  if (notebook === undefined
    || (v.modelRevision !== undefined && modelRevision === undefined)
    || (v.bindingId !== undefined && bindingId === undefined)
    || (v.previewSignature !== undefined && previewSignature === undefined)) return null;

  return Object.freeze({
    notebook,
    ...(modelRevision === undefined ? {} : { modelRevision }),
    ...(bindingId === undefined ? {} : { bindingId }),
    ...(previewSignature === undefined ? {} : { previewSignature }),
  });
}

function validateCamera(value: unknown, issues: Issues): InspectionRecordCamera | null {
  if (!checkKeys(value, 'camera', ['position', 'target', 'up', 'fov_deg', 'width', 'height'], ['projection'], issues)) return null;
  const v = value;
  const position = readVec3(v.position, 'camera.position', issues);
  const target = readVec3(v.target, 'camera.target', issues);
  const up = readVec3(v.up, 'camera.up', issues);
  // Three.js normalizes and measures vectors with squared sums: finite components can still overflow or underflow there.
  for (const [label, vector] of [['camera.position', position], ['camera.target', target], ['camera.up', up]] as const) {
    if (vector === undefined) continue;
    const squared = vector[0] * vector[0] + vector[1] * vector[1] + vector[2] * vector[2];
    if (!Number.isFinite(squared)) add(issues, 'invalid-value', label, `${label} is too large to use as a camera vector`);
    else if (label === 'camera.up' && squared === 0) {
      add(issues, 'invalid-value', label, 'camera.up must be a non-zero direction');
    }
  }
  if (position && target) {
    // Three.js measures the distance as the squared sum of the coordinate differences; it must be finite and positive.
    const dx = position[0] - target[0];
    const dy = position[1] - target[1];
    const dz = position[2] - target[2];
    const distanceSquared = dx * dx + dy * dy + dz * dz;
    if (!(Number.isFinite(distanceSquared) && distanceSquared > 0)) {
      add(issues, 'invalid-value', 'camera.position', 'camera.position and camera.target must be a finite, non-zero distance apart');
    } else if (up) {
      // CameraRig.set normalizes up and calls lookAt.  Compare normalized directions: a raw cross product of parallel
      // vectors such as [0.02, 0.05, 0.03] / [2, 5, 3] leaves a floating-point residue and must still be refused.
      const dxn = dx / Math.sqrt(distanceSquared);
      const dyn = dy / Math.sqrt(distanceSquared);
      const dzn = dz / Math.sqrt(distanceSquared);
      const upLength = Math.hypot(up[0], up[1], up[2]);
      if (!(Number.isFinite(upLength) && upLength > 0)) {
        add(issues, 'invalid-value', 'camera.up', 'camera.up must be a finite non-zero direction');
      } else {
        const ux = up[0] / upLength;
        const uy = up[1] / upLength;
        const uz = up[2] / upLength;
        const cx = dyn * uz - dzn * uy;
        const cy = dzn * ux - dxn * uz;
        const cz = dxn * uy - dyn * ux;
        const sine = Math.hypot(cx, cy, cz);
        if (!(Number.isFinite(sine) && sine > 1e-6)) {
          add(issues, 'invalid-value', 'camera.up', 'camera.up must not be collinear with the view direction');
        }
      }
    }
  }
  const fov = readNumber(v.fov_deg, 'camera.fov_deg', issues);
  if (fov !== undefined && (fov <= 0 || fov >= 180)) {
    add(issues, 'out-of-range', 'camera.fov_deg', 'camera.fov_deg must be greater than 0 and less than 180');
  }
  const width = readPositiveInteger(v.width, 'camera.width', issues);
  const height = readPositiveInteger(v.height, 'camera.height', issues);
  const projection = readProjection(v.projection, 'camera.projection', issues);

  if (position !== undefined && target !== undefined && up !== undefined && fov !== undefined
    && width !== undefined && height !== undefined && fov > 0 && fov < 180
    && (v.projection === undefined || projection !== undefined)) {
    // Subnormal FOVs such as 1e-320 pass > 0 but make tan(fov/2) underflow and the projection matrices non-finite.
    if (!cameraProjectionUsable({ position, target, up, fov_deg: fov, projection: projection ?? 'perspective', width, height })) {
      add(issues, 'invalid-value', 'camera.fov_deg', 'camera projection matrix and its inverse must be finite and invertible');
    }
  }

  if (position === undefined || target === undefined || up === undefined || fov === undefined
    || width === undefined || height === undefined
    || (v.projection !== undefined && projection === undefined)) return null;

  return Object.freeze({
    position,
    target,
    up,
    fov_deg: fov,
    ...(projection === undefined ? {} : { projection }),
    width,
    height,
  });
}

function validateAnnotation(
  value: unknown,
  index: number,
  issues: Issues,
  seenIds: Set<string>,
): AnnotationRecord | null {
  const path = `annotations[${index}]`;
  if (!checkKeys(
    value,
    path,
    ['id', 'text', 'localCadPointMm', 'label_offset_local_mm', 'anchor_world_mm_at_save'],
    ['occurrenceKey', 'nodeId', 'entityId', 'topologyToken', 'poseRevision'],
    issues,
  )) return null;
  const v = value;

  const id = readString(v.id, join(path, 'id'), issues, true);
  if (id !== undefined) {
    if (seenIds.has(id)) add(issues, 'duplicate-id', join(path, 'id'), `duplicate annotation id ${JSON.stringify(id)}`);
    else seenIds.add(id);
  }

  let text: string | undefined;
  if (v.text !== undefined) {
    if (typeof v.text !== 'string') add(issues, 'invalid-type', join(path, 'text'), 'annotation text must be a string');
    else if (v.text.trim().length === 0) add(issues, 'invalid-value', join(path, 'text'), 'annotation text must not be empty');
    else text = v.text;
  }

  const local = readVec3(v.localCadPointMm, join(path, 'localCadPointMm'), issues);
  const offset = readVec3(v.label_offset_local_mm, join(path, 'label_offset_local_mm'), issues);
  const world = readVec3(v.anchor_world_mm_at_save, join(path, 'anchor_world_mm_at_save'), issues);
  const occurrenceKey = readString(v.occurrenceKey, join(path, 'occurrenceKey'), issues, true);
  const nodeId = readString(v.nodeId, join(path, 'nodeId'), issues, true);
  const entityId = readString(v.entityId, join(path, 'entityId'), issues, true);
  const topologyToken = readString(v.topologyToken, join(path, 'topologyToken'), issues, true);
  if (v.occurrenceKey === undefined && v.nodeId === undefined) {
    add(issues, 'missing-field', path, 'an annotation needs occurrenceKey or nodeId');
  }
  const poseRevision = readPoseRevision(v.poseRevision, join(path, 'poseRevision'), issues);

  if (id === undefined || text === undefined || local === undefined || offset === undefined || world === undefined
    || (v.occurrenceKey !== undefined && occurrenceKey === undefined)
    || (v.nodeId !== undefined && nodeId === undefined)
    || (v.entityId !== undefined && entityId === undefined)
    || (v.topologyToken !== undefined && topologyToken === undefined)
    || (v.poseRevision !== undefined && poseRevision === undefined)) return null;

  return Object.freeze({
    id,
    text,
    ...(occurrenceKey === undefined ? {} : { occurrenceKey }),
    ...(nodeId === undefined ? {} : { nodeId }),
    ...(entityId === undefined ? {} : { entityId }),
    ...(topologyToken === undefined ? {} : { topologyToken }),
    localCadPointMm: local,
    label_offset_local_mm: offset,
    ...(poseRevision === undefined ? {} : { poseRevision }),
    anchor_world_mm_at_save: world,
  });
}

// -- public parsing ----------------------------------------------------------------------------

/** Validate a parsed JSON value as an inspection record; invalid input returns every diagnostic found. */
export function parseInspectionRecord(value: unknown): ParseResult<InspectionRecord> {
  const issues: Issues = [];
  if (!checkKeys(value, '', ['schema', 'model', 'camera', 'annotations'], [], issues)) {
    return { ok: false, errors: Object.freeze(issues.map((issue) => Object.freeze(issue))) };
  }
  const v = value;
  if (v.schema !== undefined) {
    if (typeof v.schema !== 'string') {
      add(issues, 'invalid-type', 'schema', 'schema must be a string');
    } else if (v.schema !== INSPECTION_RECORD_SCHEMA) {
      add(issues, 'unsupported-schema', 'schema', `unsupported inspection record schema: ${v.schema}`);
    }
  }
  const model = v.model === undefined ? null : validateModel(v.model, issues);
  const camera = v.camera === undefined ? null : validateCamera(v.camera, issues);

  let annotations: readonly AnnotationRecord[] | null = null;
  if (v.annotations !== undefined) {
    if (!Array.isArray(v.annotations)) {
      add(issues, 'invalid-type', 'annotations', 'annotations must be an array');
    } else {
      const seenIds = new Set<string>();
      const list: AnnotationRecord[] = [];
      // An index loop (not forEach) visits holes in a sparse array, so they still produce a diagnostic.
      for (let index = 0; index < v.annotations.length; index++) {
        const annotation = validateAnnotation(v.annotations[index], index, issues, seenIds);
        if (annotation !== null) list.push(annotation);
      }
      if (list.length === v.annotations.length) annotations = Object.freeze(list);
    }
  }

  if (issues.length > 0 || model === null || camera === null || annotations === null) {
    return { ok: false, errors: Object.freeze(issues.map((issue) => Object.freeze(issue))) };
  }
  return { ok: true, value: Object.freeze({ schema: INSPECTION_RECORD_SCHEMA, model, camera, annotations }) };
}

/** Parse JSON text and validate it as an inspection record.  Syntax errors are diagnostics, never exceptions. */
export function parseInspectionRecordJson(text: string): ParseResult<InspectionRecord> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'the record is not valid JSON';
    return { ok: false, errors: Object.freeze([Object.freeze({ code: 'invalid-json', path: '', message })]) };
  }
  return parseInspectionRecord(value);
}

// -- version gates -----------------------------------------------------------------------------

const verdict = (name: RecordVerdictName, message: string): RecordVerdict =>
  Object.freeze({ verdict: name, accepted: name === 'same', message });

/** The formal import gate: the record's `modelRevision` must equal the current model's verified revision.
 *  A record that only carries the old `previewSignature` is refused here (read it through the compatibility entry). */
export function checkRecordRevision(record: InspectionRecord, current: CurrentModelRevision): RecordVerdict {
  const recorded = record.model.modelRevision;
  if (recorded === undefined) {
    if (record.model.previewSignature !== undefined) {
      return verdict('legacy-signature', 'the record carries only the old preview signature, not a model revision');
    }
    return verdict('malformed', 'the record has no modelRevision');
  }
  if (typeof recorded !== 'string' || !SHA256.test(recorded)) {
    return verdict('malformed', "the record's modelRevision is not a sha256 revision");
  }
  if (current.status !== 'verified' || typeof current.model_revision !== 'string' || !SHA256.test(current.model_revision)) {
    return verdict('unverifiable', 'the current model cannot be verified');
  }
  if (recorded !== current.model_revision) {
    return verdict('different', 'the record was saved against another revision of the model');
  }
  return verdict('same', 'the record belongs to this revision of the model');
}

/** The independent compatibility entry: match a legacy record by its preview signature. */
export function checkCompatRecordRevision(record: InspectionRecord, currentSignature: string): RecordVerdict {
  const recorded = record.model.previewSignature;
  if (recorded === undefined) return verdict('malformed', 'the record has no previewSignature');
  if (!SHA256.test(recorded)) return verdict('malformed', "the record's previewSignature is not a sha256 digest");
  if (!SHA256.test(currentSignature)) return verdict('unverifiable', 'the current preview cannot be verified');
  if (recorded !== currentSignature) {
    return verdict('different', 'the record was saved against another preview of the model');
  }
  return verdict('same', 'the record belongs to this preview of the model');
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(',')}}`;
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/** The compatibility-layer signature of a preview:
 *  `sha256(canonicalJson(sorted [{node_id, definition_id, part_key, transform}]))`. */
export async function previewSignatureOf(nodes: readonly PreviewNode[]): Promise<string> {
  const entries = nodes
    .map((node) => ({
      node_id: node.nodeId,
      definition_id: node.definitionId,
      part_key: node.partKey,
      transform: node.transform,
    }))
    .sort((a, b) => (a.node_id < b.node_id ? -1 : a.node_id > b.node_id ? 1 : 0));
  return sha256Hex(canonicalJson(entries));
}
