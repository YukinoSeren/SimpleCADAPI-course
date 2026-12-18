// Shared viewport hits (E-04): who a click landed on and where, in the pose the click saw.  Pure functions over the
// renderer's poses (E-03) and the preview's binding keys (E-02c); SceneView calls them for every pick path, so the
// candidate a tool is offered and the hit it finally gets are built once, from the same intersection.
//
// Coordinates follow scene/explode-pose.ts (H = R D F); this module only reads matrices, it never builds a pose.

import * as THREE from 'three';

import type { InspectionEntityKind, InspectionHit } from '../lib/inspection-contracts';
import { GLTF_TO_CAD } from './cad-three';
import { worldPointToPose, type InspectionPose } from './explode-pose';
import type { NodeOccurrence } from './renderer';

/** What a hit reads from the viewport (BRepRenderer has all of it). */
export type InspectionHitSource = {
  readonly modelRoot: THREE.Object3D;
  readonly poseRevision: number;
  readonly sceneGeneration: number;
  readonly currentBindingId: string | null;
  getNodeDisplayMatrix(nodeId: string): THREE.Matrix4 | null;
  getNodeAssembledMatrix(nodeId: string): THREE.Matrix4 | null;
  nodeOccurrence(nodeId: string): NodeOccurrence | null;
};

/** A node's poses now, with the revision and scene they belong to. */
export type NodeInspectionPose = {
  readonly pose: InspectionPose;
  readonly poseRevision: number;
  readonly sceneGeneration: number;
};

const ENTITY_KINDS = ['solid', 'face', 'edge', 'vertex'] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];

/** The kind and topology token at the end of an entity id, or null when it does not end in `<kind>/<token>`.
 *
 * Entity ids are `entity/<definition>/[body:<name>/]<kind>/<token>` (scene/preview.py).  They are read from the END: the
 * definition and the body name are names the notebook chose, so they may be `face` or `edge`, or (an open body) contain a
 * `/`; a token is a kernel topology id, the last segment (as the preview sidecar's `topo_id` already takes it).  Two
 * definitions that share one mesh share these ids (the first definition's prefix); only the token is meaningful across
 * them, and a binding only becomes ready once every definition drawing the mesh has its tokens. */
export function entityKindAndToken(entityId: string): { kind: EntityKind; token: string } | null {
  const segments = entityId.split('/');
  if (segments[0] !== 'entity' || segments.length < 4) return null;
  const kind = segments[segments.length - 2];
  const token = segments[segments.length - 1];
  if (!(ENTITY_KINDS as readonly string[]).includes(kind) || token.length === 0) return null;
  return { kind: kind as EntityKind, token };
}

/** The topology token of an entity id of kind *kind*, or null when the id is of another kind or not of that shape. */
export function entityTopologyToken(entityId: string, kind: InspectionEntityKind): string | null {
  const parsed = entityKindAndToken(entityId);
  return parsed?.kind === kind ? parsed.token : null;
}

const GLTF_TO_CAD_LINEAR = new THREE.Matrix3().setFromMatrix4(GLTF_TO_CAD);

/** Fresh copies of a node's assembled and display matrices and the model root's world matrix; null for a node not on
 * screen.  `offsetMm` is what the display adds to the assembled translation, in root CAD axes (D = T(F d) B). */
export function nodeInspectionPose(source: InspectionHitSource, nodeId: string): NodeInspectionPose | null {
  const assembled = source.getNodeAssembledMatrix(nodeId);
  const display = source.getNodeDisplayMatrix(nodeId);
  if (!assembled || !display) return null;
  source.modelRoot.updateWorldMatrix(true, false);
  const shift = new THREE.Vector3().setFromMatrixPosition(display)
    .sub(new THREE.Vector3().setFromMatrixPosition(assembled))
    .applyMatrix3(GLTF_TO_CAD_LINEAR);
  return {
    pose: { assembled, display, root: source.modelRoot.matrixWorld.clone(), offsetMm: [shift.x, shift.y, shift.z] },
    poseRevision: source.poseRevision,
    sceneGeneration: source.sceneGeneration,
  };
}

const tuple = (v: THREE.Vector3): [number, number, number] => [v.x, v.y, v.z];

/** The hit on node *nodeId* at *worldPoint* (Three world metres), of entity *entityId* of kind *kind* (both null for a
 * whole-part pick).  null when the node is not a bound instance (no occurrence key: a package scene, a hand-made node),
 * not on screen, or drawn with a singular pose. */
export function buildInspectionHit(
  source: InspectionHitSource,
  nodeId: string,
  kind: InspectionEntityKind | null,
  entityId: string | null,
  worldPoint: THREE.Vector3,
): InspectionHit | null {
  const occurrence = source.nodeOccurrence(nodeId);
  if (!occurrence) return null;
  const posed = nodeInspectionPose(source, nodeId);
  if (!posed) return null;
  const mapped = worldPointToPose(posed.pose, worldPoint);
  if (!mapped) return null;
  const token = kind === null || entityId === null ? null : entityTopologyToken(entityId, kind);
  return {
    nodeId,
    occurrenceKey: occurrence.occurrenceKey,
    definitionBindingKey: occurrence.definitionBindingKey,
    ...(kind !== null && token !== null ? { kind, topologyToken: token } : {}),
    entityId,
    bindingId: source.currentBindingId,
    sceneGeneration: posed.sceneGeneration,
    poseRevision: posed.poseRevision,
    worldPointM: tuple(worldPoint),
    localCadPointMm: tuple(mapped.localCadMm),
    assembledCadPointMm: tuple(mapped.assembledCadMm),
  };
}
