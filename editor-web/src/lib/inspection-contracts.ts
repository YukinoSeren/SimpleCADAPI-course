import Ajv2020 from 'ajv/dist/2020';
import type { Matrix4, Ray, Vector3 } from 'three';

import schema from '../../../src/simplecadapi/contracts/inspection-http-1.schema.json';

type CadPointMm = readonly [number, number, number];
type WorldPointM = readonly [number, number, number];
export type InspectionEntityKind = 'vertex' | 'edge' | 'face';

export type InspectionQueryIdentity = {
  server_instance_id: string;
  activation_epoch: number;
  kernel_epoch: number;
  binding_id: string;
  request_id: number;
};

type SectionIdentity = {
  occurrence_key: string;
  section_session_id: string;
  plane_revision: number;
};

export type MeasureOperand = {
  occurrence_key: string;
  definition_binding_key: string;
  kind: InspectionEntityKind;
  topology_token: string;
};

type MeasureIdentity = { entities: readonly MeasureOperand[] };
type DiagnosticIdentity = { workspace_id?: string; notebook_key?: string };

export type SectionRequest = InspectionQueryIdentity & SectionIdentity & {
  origin_mm: CadPointMm;
  normal: CadPointMm;
  samples_per_edge?: number;
  max_chord_error_mm?: number;
};
export type MeasureRequest = InspectionQueryIdentity & MeasureIdentity;

export type InspectionErrorCode =
  | 'invalid_request' | 'invalid_selection' | 'not_ready' | 'stale_model' | 'superseded'
  | 'target_missing' | 'target_ambiguous' | 'binding_mismatch' | 'invalid_plane'
  | 'transport_error' | 'internal_error';
type QueryError = Partial<InspectionQueryIdentity> & DiagnosticIdentity & {
  ok: false;
  error_code: InspectionErrorCode;
  message: string;
};

type SectionFailureStatus = 'contact_only' | 'filtered_empty' | 'incomplete'
  | 'precision_unmet' | 'budget_exceeded' | 'solve_failed';
export type SectionStatus = 'ready' | 'empty' | SectionFailureStatus;

export type SectionContour = {
  index: number;
  samples_3d: readonly CadPointMm[];
} & (
  | { closed: true; role?: 'material' | 'hole'; area: number | null }
  | { closed: false; role?: never; area: null }
);

type SectionEvidence = { raw_edge_count: number | null; raw_vertex_count: number | null };
type ReadySection = {
  ok: true;
  section_status: 'ready';
  contours: readonly [SectionContour, ...SectionContour[]];
  raw_edge_count: number;
  raw_vertex_count: number;
} & ({ area_valid: true; material_area: number } | { area_valid: false; material_area: null });
type NoSectionGeometry = { contours: readonly []; area_valid: false; material_area: null };
type EmptySection = NoSectionGeometry & {
  ok: true;
  section_status: 'empty';
  raw_edge_count: 0;
  raw_vertex_count: 0;
};
type FailedSection = NoSectionGeometry & SectionEvidence & { ok: false; message: string } & {
  [Status in SectionFailureStatus]: { section_status: Status; error_code: Status }
}[SectionFailureStatus];

export type SectionReply =
  | (InspectionQueryIdentity & SectionIdentity & DiagnosticIdentity & (ReadySection | EmptySection | FailedSection))
  | (QueryError & Partial<SectionIdentity>);

export type MeasurementReading = { id: string } & (
  | { status: 'ready'; value: number; unit: 'mm' | 'deg'; anchors: readonly {
      occurrence_key: string;
      assembled_cad_point_mm: CadPointMm;
    }[] }
  | { status: 'solve_failed'; message: string; retryable: boolean }
);

export type MeasureReply =
  | (InspectionQueryIdentity & MeasureIdentity & DiagnosticIdentity & { ok: true; measurements: readonly MeasurementReading[] })
  | (QueryError & Partial<MeasureIdentity>);

type Payloads = {
  section_request: SectionRequest;
  section_reply: SectionReply;
  measure_request: MeasureRequest;
  measure_reply: MeasureReply;
};
export type InspectionContract = keyof Payloads;

const validator = new Ajv2020({ strict: false, strictNumbers: true });
validator.addSchema(schema);

/** The route and the client use the same schema for requests and classified replies. */
export function isInspectionPayload<Contract extends InspectionContract>(
  contract: Contract, value: unknown,
): value is Payloads[Contract] {
  return validator.getSchema(`${schema.$id}#/$defs/${contract}`)?.(value) === true;
}

const QUERY_FIELDS = ['server_instance_id', 'activation_epoch', 'kernel_epoch', 'binding_id', 'request_id'] as const;
const SECTION_FIELDS = ['occurrence_key', 'section_session_id', 'plane_revision'] as const;
const OPERAND_FIELDS = ['occurrence_key', 'definition_binding_key', 'kind', 'topology_token'] as const;

type RequestIdentity = InspectionQueryIdentity & (SectionIdentity | MeasureIdentity);
type ReplyIdentity = Partial<InspectionQueryIdentity & SectionIdentity & MeasureIdentity> & {
  ok: boolean;
  section_status?: SectionStatus;
};

function sameFields<Key extends string>(
  fields: readonly Key[], issued: Record<Key, unknown>, echo: Partial<Record<Key, unknown>>, allowMissing: boolean,
): boolean {
  return fields.every(field => (allowMissing && echo[field] === undefined) || issued[field] === echo[field]);
}

function sameOperands(issued: readonly MeasureOperand[], echoed: readonly MeasureOperand[]): boolean {
  return issued.length === echoed.length && issued.every((operand, i) => sameFields(OPERAND_FIELDS, operand, echoed[i], false));
}

/** Call after decoding the endpoint reply. Pass null when the tool or its current request has been retired. */
export function inspectionReplyMatches(issued: RequestIdentity, current: RequestIdentity | null, reply: ReplyIdentity): boolean {
  const partialError = !reply.ok && reply.section_status === undefined;
  if (!current || !sameFields(QUERY_FIELDS, issued, current, false) || !sameFields(QUERY_FIELDS, issued, reply, partialError)) return false;

  if ('section_session_id' in issued) {
    return 'section_session_id' in current && reply.entities === undefined &&
      sameFields(SECTION_FIELDS, issued, current, false) && sameFields(SECTION_FIELDS, issued, reply, partialError);
  }

  return 'entities' in current && reply.section_session_id === undefined && reply.section_status === undefined &&
    sameOperands(issued.entities, current.entities) &&
    (reply.entities === undefined ? partialError : sameOperands(issued.entities, reply.entities));
}

// Viewport contracts use local names and units. They are not serialized as HTTP payloads.

/** One confirmed viewport hit on a bound instance (E-04), taken from the pose the click saw.
 *
 * Coordinates (docs/designs/zxr.md, 3.4): with R the model root's world matrix, D the node's display matrix, B its
 * assembled matrix and F CAD mm -> glTF m, `localCadPointMm = (R D F)^-1 worldPointM` and
 * `assembledCadPointMm = F^-1 B F localCadPointMm`.  The local point does not depend on the explode pose; the assembled
 * point is where the real assembly has it (what a measurement reads); `worldPointM` is where the click landed on screen.
 * A vertex hit gives the vertex itself and an edge hit the nearest point of the edge's drawn segment, not the ray's.
 *
 * Validity: a hit names the scene it was made in.  It is stale once `sceneGeneration` differs from the viewport's
 * (SceneView.isHitCurrent) or `bindingId` differs from the binding a query is made under; never send a stale hit on.
 * `poseRevision` is the display pose of the click (frame lookups); later poses do not invalidate the local point. */
export type InspectionHit = {
  nodeId: string;
  /** The instance (E-02c `occurrence_key`): two instances sharing one mesh have two keys. */
  occurrenceKey: string;
  /** The definition and raw body the instance draws (E-02c `definition_binding_key`). */
  definitionBindingKey: string;
  /** The entity's kind; absent for a whole-part pick (component and solid selection modes). */
  kind?: InspectionEntityKind;
  entityId: string | null;
  /** The entity's topology token in its definition; present exactly when `kind` is (see `inspectionMeasureOperand`). */
  topologyToken?: string;
  /** The binding the page vouched for as the model on screen when the hit was made; null when none was. */
  bindingId: string | null;
  /** The viewport's scene generation when the hit was made (a scene load or clear changes it). */
  sceneGeneration: number;
  poseRevision: number;
  /** Three world metres (the displayed pose). */
  worldPointM: WorldPointM;
  localCadPointMm: CadPointMm;
  assembledCadPointMm: CadPointMm;
};

/** The measurement operand of an entity hit; null for a whole-part hit. */
export function inspectionMeasureOperand(hit: InspectionHit): MeasureOperand | null {
  if (hit.kind === undefined || hit.topologyToken === undefined) return null;
  return {
    occurrence_key: hit.occurrenceKey,
    definition_binding_key: hit.definitionBindingKey,
    kind: hit.kind,
    topology_token: hit.topologyToken,
  };
}

/** M-03 hands a confirmed viewport pick to the current tool once. */
export type InspectionPickReceiver = (hit: InspectionHit) => void;

export type UnbatchReason = 'explode' | 'section';
export type DisplayMatrixChangeEvent = {
  /** An empty array marks a full reset. */
  nodeIds: readonly string[];
  poseRevision: number;
};

export interface InspectionDisplayMatrices {
  setUnbatchNodes(reason: UnbatchReason, nodeIds: ReadonlySet<string>): void;
  clearUnbatchReason(reason: UnbatchReason): void;
  onDisplayMatrixChanged(listener: (event: DisplayMatrixChangeEvent) => void): () => void;
  /** Matrix in modelRoot-local glTF meters, including display-only changes. */
  getNodeDisplayMatrix(nodeId: string): Matrix4 | null;
  /** Original assembly matrix in modelRoot-local glTF meters. */
  getNodeAssembledMatrix(nodeId: string): Matrix4 | null;
}

/** S-04 supplies visibility of the displayed scene without changing the selected geometry. */
export interface InspectionSectionVisibility {
  /** Whether the world-space point on this node survives the active section. */
  keepsPoint(nodeId: string, worldPoint: Vector3): boolean;
  /** First visible model surface in world meters, excluding tool overlays. */
  nearestVisibleSurface(ray: Ray): Vector3 | null;
}
