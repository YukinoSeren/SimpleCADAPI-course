// Section-aware picking, segment clipping, entity retention, and visible-surface
// occlusion queries (S-04).
//
// Pure geometry and scene-graph helpers consumed by SceneView (`pick`,
// `pickMeasurementCandidates`, `keepsPoint`, `nearestVisibleSurface`, and
// `sectionKeepsEntity`). Every tolerance below is named separately by role so
// the shared zero-bias geometric boundary, CSS screen picking tolerance,
// measurement candidate occlusion allowance, and annotation same-depth reference
// are never conflated.

import * as THREE from 'three';

import type { InspectionEntityKind } from '../lib/inspection-contracts';
import { isOrthographic } from './camera-projection';
import type { EntitySidecar, FaceGroup } from './scene2';

// -- Named tolerances (explicitly separated by role) ---------------------------

/** Shared geometric half-space bias (0 m): `planeWorld.distanceToPoint(p) >= 0` is kept. */
export const SECTION_GEOMETRY_PLANE_BIAS_M = 0;

/** CSS pixel screen-space picking tolerance for edges (both ordinary pick and measurement). */
export const PICK_EDGE_SCREEN_TOLERANCE_PX = 5;

/** CSS pixel screen-space picking tolerance for vertices (both ordinary pick and measurement). */
export const PICK_VERTEX_SCREEN_TOLERANCE_PX = 8;

/**
 * Sightline depth occlusion tolerance for measurement / picking candidates (metres).
 * Used along each candidate's own projected ray: an occluder closer than
 * `candidateDepth - MEASUREMENT_OCCLUSION_DEPTH_TOLERANCE_M` hides the candidate.
 */
export const MEASUREMENT_OCCLUSION_DEPTH_TOLERANCE_M = 5e-6;

/**
 * Reference same-depth tolerance for IA-04 annotation occlusion (metres).
 * Note: `nearestVisibleSurface(ray)` always returns the exact world intersection
 * point without applying this tolerance; IA-04 applies it when comparing
 * `anchorT - surfaceT > ANNOTATION_SAME_DEPTH_TOLERANCE_M`.
 */
export const ANNOTATION_SAME_DEPTH_TOLERANCE_M = 1e-6;

// -- Types ---------------------------------------------------------------------

/** Minimal read-only slice of an active S-02 section clip needed for visibility queries. */
export type SectionClipPlaneLike = {
  readonly nodeId: string;
  readonly planeWorld: THREE.Plane;
};

export type ClippedSegment = readonly [THREE.Vector3, THREE.Vector3];

export type RaySegmentClosest = {
  readonly pointOnSegment: THREE.Vector3;
  readonly pointOnRay: THREE.Vector3;
  readonly distanceSq: number;
};

export type PickScreenThresholds = {
  readonly perPixel: number;
  readonly lineThreshold: number;
  readonly pointsThreshold: number;
};

export type NearestVisibleSurfaceOptions = {
  readonly clip: SectionClipPlaneLike | null;
  readonly isEffectivelyVisible?: (object: THREE.Object3D) => boolean;
  readonly extraPointVisible?: ((nodeId: string, pointWorld: THREE.Vector3) => boolean) | null;
  /**
   * Optional precollected model surface meshes whose world matrices are already up to date.
   * When supplied, avoids repeating `modelRoot.updateMatrixWorld(true)` and scene traversal
   * across multiple occlusion queries within the same pick pass.
   */
  readonly precollectedMeshes?: THREE.Mesh[];
};

export type SectionKeepsEntityParams = {
  readonly clip: SectionClipPlaneLike | null;
  readonly nodeId: string;
  readonly kind: InspectionEntityKind;
  readonly entityId: string;
  readonly nodeObject: THREE.Object3D | undefined;
  readonly sidecar: EntitySidecar | null;
};

// -- Half-space predicates & segment clipping ----------------------------------

function isFiniteVec3(v: THREE.Vector3): boolean {
  return Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
}

/**
 * Whether `worldPoint` on `nodeId` survives the active section clip.
 * - Inactive clip (`clip === null`) or non-target node -> `true`.
 * - Target node -> `s = planeWorld.distanceToPoint(worldPoint) >= 0` (zero bias;
 *   points on the plane remain kept on both orientations).
 */
export function sectionClipKeepsPoint(
  clip: SectionClipPlaneLike | null,
  nodeId: string,
  worldPoint: THREE.Vector3,
): boolean {
  if (!clip || clip.nodeId !== nodeId) return true;
  return clip.planeWorld.distanceToPoint(worldPoint) >= SECTION_GEOMETRY_PLANE_BIAS_M;
}

/**
 * Clamp a plane intersection point so IEEE-754 rounding never leaves it at a
 * microscopic negative signed distance (e.g. `-1e-17 m`), which would cause a
 * subsequent zero-bias `sectionClipKeepsPoint` check to reject the clipped endpoint.
 */
function snapIntersectionToKeptSide(
  point: THREE.Vector3,
  keptEndpoint: THREE.Vector3,
  planeWorld: THREE.Plane,
): THREE.Vector3 {
  let signed = planeWorld.distanceToPoint(point);
  if (signed >= SECTION_GEOMETRY_PLANE_BIAS_M) return point;

  // Project directly onto the plane first.
  planeWorld.projectPoint(point, point);
  signed = planeWorld.distanceToPoint(point);
  if (signed >= SECTION_GEOMETRY_PLANE_BIAS_M) return point;

  // If projection still rounded 1 ULP below zero, nudge by the minimal non-negative step
  // along the plane normal (or toward the kept endpoint if normal is degenerate).
  const normalLenSq = planeWorld.normal.lengthSq();
  if (normalLenSq > 0) {
    const step = Math.max(-signed / normalLenSq, Number.EPSILON * (1 + point.length()));
    point.addScaledVector(planeWorld.normal, step * 2);
    if (planeWorld.distanceToPoint(point) >= SECTION_GEOMETRY_PLANE_BIAS_M) return point;
  }

  // Guaranteed fallback: interpolate minimally toward the strictly kept endpoint.
  let alpha = Number.EPSILON;
  while (alpha <= 1 && planeWorld.distanceToPoint(point) < SECTION_GEOMETRY_PLANE_BIAS_M) {
    point.lerp(keptEndpoint, alpha);
    alpha *= 2;
  }
  return point;
}

/**
 * Clip a world-space segment `[a, b]` against the retained half-space
 * `planeWorld.distanceToPoint(p) >= 0` (zero bias).
 *
 * Returns:
 * - `null` when both endpoints lie strictly on the clipped side (`s < 0`);
 * - `[a.clone(), b.clone()]` when both endpoints are retained (`s >= 0`);
 * - `[kept, intersection]` or `[intersection, kept]` when crossing the plane,
 *   preserving segment orientation and ensuring `distanceToPoint(intersection) >= 0`.
 */
export function clipSegmentToHalfSpace(
  a: THREE.Vector3,
  b: THREE.Vector3,
  planeWorld: THREE.Plane,
): ClippedSegment | null {
  const da = planeWorld.distanceToPoint(a);
  const db = planeWorld.distanceToPoint(b);
  const aKept = da >= SECTION_GEOMETRY_PLANE_BIAS_M;
  const bKept = db >= SECTION_GEOMETRY_PLANE_BIAS_M;

  if (!aKept && !bKept) return null;
  if (aKept && bKept) return [a.clone(), b.clone()];

  const denom = da - db;
  const t = denom === 0 ? 0.5 : Math.min(1, Math.max(0, da / denom));
  const intersection = a.clone().lerp(b, t);
  if (aKept) {
    snapIntersectionToKeptSide(intersection, a, planeWorld);
    return [a.clone(), intersection];
  }
  snapIntersectionToKeptSide(intersection, b, planeWorld);
  return [intersection, b.clone()];
}

/** Closest point on a finite world-space segment `[a, b]` to `ray` (with ray parameter clamped to `>= 0`). */
export function closestPointOnSegmentToRay(
  ray: THREE.Ray,
  a: THREE.Vector3,
  b: THREE.Vector3,
): RaySegmentClosest {
  const pointOnRay = new THREE.Vector3();
  const pointOnSegment = new THREE.Vector3();
  const distanceSq = ray.distanceSqToSegment(a, b, pointOnRay, pointOnSegment);
  return { pointOnSegment, pointOnRay, distanceSq };
}

/** Read the world-space endpoints of the segment at `segmentStartIndex` from a `LineSegments` object. */
export function readLineSegmentWorldEndpoints(
  line: THREE.LineSegments,
  segmentStartIndex: number,
): ClippedSegment | null {
  if (!Number.isInteger(segmentStartIndex) || segmentStartIndex < 0) return null;
  const position = line.geometry.getAttribute('position');
  if (!position) return null;
  const index = line.geometry.index;
  const count = index ? index.count : position.count;
  if (segmentStartIndex + 1 >= count) return null;
  const i0 = index ? index.getX(segmentStartIndex) : segmentStartIndex;
  const i1 = index ? index.getX(segmentStartIndex + 1) : segmentStartIndex + 1;
  if (i0 < 0 || i0 >= position.count || i1 < 0 || i1 >= position.count) return null;
  const a = new THREE.Vector3().fromBufferAttribute(position, i0).applyMatrix4(line.matrixWorld);
  const b = new THREE.Vector3().fromBufferAttribute(position, i1).applyMatrix4(line.matrixWorld);
  return [a, b];
}

/**
 * Resolve the visible world-space hit point on a `LineSegments` intersection.
 *
 * When `clip` targets this node, the hit segment is first clipped to the retained
 * half-space (`s >= 0`) and the closest point on the retained sub-segment to `ray`
 * is returned (`null` if the entire segment lies on the clipped side).
 * When unclipped or on another node, the closest point on the original segment is
 * returned (matching `hit.point`).
 */
export function resolveClippedEdgeHitPoint(
  ray: THREE.Ray,
  line: THREE.LineSegments,
  hit: THREE.Intersection,
  clip: SectionClipPlaneLike | null,
): THREE.Vector3 | null {
  const nodeId = typeof line.userData.nodeId === 'string' ? line.userData.nodeId : null;
  if (!clip || nodeId !== clip.nodeId) {
    return hit.point.clone();
  }
  if (typeof hit.index !== 'number') return null;
  const endpoints = readLineSegmentWorldEndpoints(line, hit.index);
  if (!endpoints) return null;
  const clipped = clipSegmentToHalfSpace(endpoints[0], endpoints[1], clip.planeWorld);
  if (!clipped) return null;
  return closestPointOnSegmentToRay(ray, clipped[0], clipped[1]).pointOnSegment;
}

// -- Screen-space thresholds & projection helpers ------------------------------

/**
 * Compute conservative world-space raycaster pre-filter thresholds for both
 * perspective and orthographic cameras using the model's far bounding-sphere
 * extent so far-side edges/vertices within CSS pixel tolerance are never missed.
 */
export function computePickThresholds(
  camera: THREE.PerspectiveCamera,
  modelRoot: THREE.Object3D,
  viewportHeightPx: number,
): PickScreenThresholds | null {
  if (!(viewportHeightPx > 0)) return null;
  const projY = camera.projectionMatrix.elements[5];
  if (!Number.isFinite(projY) || Math.abs(projY) <= 1e-12) return null;
  const sphere = new THREE.Box3().setFromObject(modelRoot).getBoundingSphere(new THREE.Sphere());
  if (sphere.isEmpty()) return null;
  const scale = isOrthographic(camera) ? 1 : camera.position.distanceTo(sphere.center) + sphere.radius;
  const perPixel = (2 * scale) / (viewportHeightPx * Math.abs(projY));
  if (!Number.isFinite(perPixel) || perPixel <= 0) return null;
  return {
    perPixel,
    lineThreshold: perPixel * PICK_EDGE_SCREEN_TOLERANCE_PX,
    pointsThreshold: perPixel * PICK_VERTEX_SCREEN_TOLERANCE_PX,
  };
}

/** Screen distance in CSS pixels between a world point and pointer NDC `(pointerNdc.x, pointerNdc.y)`. */
export function screenDistancePx(
  worldPoint: THREE.Vector3,
  camera: THREE.Camera,
  pointerNdc: THREE.Vector2,
  viewportWidthPx: number,
  viewportHeightPx: number,
): { readonly screenDistance: number; readonly projected: THREE.Vector3 } {
  const projected = worldPoint.clone().project(camera);
  const screenDistance = Math.hypot(
    ((projected.x - pointerNdc.x) * viewportWidthPx) / 2,
    ((projected.y - pointerNdc.y) * viewportHeightPx) / 2,
  );
  return { screenDistance, projected };
}

// -- Visible model surface occlusion query (`nearestVisibleSurface`) -----------

function isOverlayObject(object: THREE.Object3D): boolean {
  return object.name === 'entity-overlay' || object.userData.pickable === false;
}

export function collectVisibleModelMeshes(
  modelRoot: THREE.Object3D,
  isEffectivelyVisible: (object: THREE.Object3D) => boolean = () => true,
): THREE.Mesh[] {
  if (!modelRoot.visible) return [];
  const meshes: THREE.Mesh[] = [];
  const visit = (object: THREE.Object3D): void => {
    if (!object.visible || isOverlayObject(object)) return;
    // Only model surface meshes on FACE_LAYER (bit 0) participate in occlusion;
    // objects placed exclusively on OVERLAY_LAYER or EDGE_LAYER are excluded even
    // if a caller forgets to mark `userData.pickable = false`.
    if (object instanceof THREE.Mesh && (object.layers.mask & 1) !== 0) {
      if (typeof object.userData.nodeId === 'string' && isEffectivelyVisible(object)) {
        meshes.push(object);
      }
    }
    for (const child of object.children) {
      visit(child);
    }
  };
  for (const child of modelRoot.children) {
    visit(child);
  }
  return meshes;
}

/**
 * Find the first visible model surface intersection along `ray` in world metres,
 * excluding tool overlays, handles, helper frames, highlights, contour layers,
 * and clipped-away geometry of the active section target.
 *
 * Uses a fresh independent `THREE.Raycaster` with a normalized copy of `ray.direction`
 * so caller state and `SceneView.raycaster` are never mutated. Returns the exact
 * world intersection point without applying any consumer depth tolerance.
 */
export function nearestVisibleSurfaceOnRoot(
  modelRoot: THREE.Object3D,
  ray: THREE.Ray,
  options: NearestVisibleSurfaceOptions,
): THREE.Vector3 | null {
  if (!isFiniteVec3(ray.origin) || !isFiniteVec3(ray.direction)) return null;
  const dirLenSq = ray.direction.lengthSq();
  if (!Number.isFinite(dirLenSq) || dirLenSq <= 1e-24) return null;

  let meshes: THREE.Mesh[];
  if (options.precollectedMeshes) {
    meshes = options.precollectedMeshes;
  } else {
    modelRoot.updateMatrixWorld(true);
    if (!modelRoot.visible) return null;
    const isEffectivelyVisible = options.isEffectivelyVisible ?? (() => true);
    meshes = collectVisibleModelMeshes(modelRoot, isEffectivelyVisible);
  }
  if (!meshes.length) return null;

  const direction = ray.direction.clone().divideScalar(Math.sqrt(dirLenSq));
  const raycaster = new THREE.Raycaster(ray.origin.clone(), direction, 0, Infinity);
  const hits = raycaster.intersectObjects(meshes, false);
  for (const hit of hits) {
    if (!Number.isFinite(hit.distance) || hit.distance < 0) continue;
    const nodeId = hit.object.userData.nodeId;
    if (typeof nodeId !== 'string') continue;
    if (!sectionClipKeepsPoint(options.clip, nodeId, hit.point)) continue;
    if (options.extraPointVisible && !options.extraPointVisible(nodeId, hit.point)) continue;
    return hit.point.clone();
  }
  return null;
}

// -- Whole-entity section retention query (`sectionKeepsEntity`) ---------------

function isDifferentNodeSubtree(child: THREE.Object3D, root: THREE.Object3D, nodeId: string): boolean {
  return child !== root && typeof child.userData.nodeId === 'string' && child.userData.nodeId !== nodeId;
}

function findNodePoints(nodeObject: THREE.Object3D, nodeId: string, entityId: string): { points: THREE.Points; index: number } | null {
  let found: { points: THREE.Points; index: number } | null = null;
  const visit = (object: THREE.Object3D): void => {
    if (found || object.name === 'entity-overlay') return;
    if (isDifferentNodeSubtree(object, nodeObject, nodeId)) return;
    if (object instanceof THREE.Points) {
      const ids = object.userData.vertexEntityIds;
      if (Array.isArray(ids)) {
        const index = ids.indexOf(entityId);
        if (index >= 0) {
          found = { points: object, index };
          return;
        }
      }
    }
    for (const child of object.children) visit(child);
  };
  visit(nodeObject);
  return found;
}

function findNodeLineSegments(nodeObject: THREE.Object3D, nodeId: string): THREE.LineSegments | null {
  let fallback: THREE.LineSegments | null = null;
  let preferred: THREE.LineSegments | null = null;
  const visit = (object: THREE.Object3D): void => {
    if (preferred || object.name === 'entity-overlay') return;
    if (isDifferentNodeSubtree(object, nodeObject, nodeId)) return;
    if (object instanceof THREE.LineSegments) {
      if (object.name === 'cad-edge-pick') {
        preferred = object;
        return;
      }
      if (!fallback) fallback = object;
    }
    for (const child of object.children) visit(child);
  };
  visit(nodeObject);
  return preferred ?? fallback;
}

function findNodeFaceMesh(nodeObject: THREE.Object3D, nodeId: string): THREE.Mesh | null {
  let fallback: THREE.Mesh | null = null;
  let preferred: THREE.Mesh | null = null;
  const visit = (object: THREE.Object3D): void => {
    if (preferred || object.name === 'entity-overlay') return;
    if (isDifferentNodeSubtree(object, nodeObject, nodeId)) return;
    if (object instanceof THREE.Mesh && object.userData.pickable !== false && (object.layers.mask & 1) !== 0) {
      if (object.name === 'cad-faces') {
        preferred = object;
        return;
      }
      if (!fallback) fallback = object;
    }
    for (const child of object.children) visit(child);
  };
  visit(nodeObject);
  return preferred ?? fallback;
}

function validateGroups(groups: readonly FaceGroup[], stride: number, totalCount: number): boolean {
  if (!groups.length) return false;
  let validPrimitiveCount = 0;
  for (const group of groups) {
    if (!Number.isInteger(group.first_index) || !Number.isInteger(group.index_count)) return false;
    if (group.first_index < 0 || group.index_count < stride || group.index_count % stride !== 0) return false;
    if (group.first_index + group.index_count > totalCount) return false;
    validPrimitiveCount += group.index_count / stride;
  }
  return validPrimitiveCount > 0;
}

/**
 * Determine whether the active section clip retains any displayed geometry of
 * entity `(nodeId, kind, entityId)`.
 *
 * - `true`: entity identity and geometry are valid, and at least part of it is
 *   retained (`s >= 0`), or the clip is inactive / targets another node.
 * - `false`: entity identity and geometry are valid, and every vertex / segment /
 *   triangle of that entity lies strictly on the clipped side (`s < 0`).
 * - `null`: node, sidecar, entity kind, group range, or geometry buffer cannot be
 *   confirmed reliably (callers should revalidate binding/identity rather than
 *   treating the entity as clipped away).
 *
 * Node visibility/isolation and screen occlusion are intentionally separate concerns.
 */
export function sectionKeepsEntityInNode(params: SectionKeepsEntityParams): boolean | null {
  const { clip, nodeId, kind, entityId, nodeObject, sidecar } = params;
  if (!nodeObject || !sidecar || !entityId) return null;

  if (sidecar.entities.length > 0) {
    const entity = sidecar.entities.find((item) => item.entity_id === entityId);
    if (!entity || entity.kind !== kind) return null;
  }

  nodeObject.updateWorldMatrix(true, true);
  const clipApplies = clip !== null && clip.nodeId === nodeId;

  if (kind === 'vertex') {
    const found = findNodePoints(nodeObject, nodeId, entityId);
    if (!found) return null;
    const position = found.points.geometry.getAttribute('position');
    if (!position || found.index < 0 || found.index >= position.count) return null;
    if (!clipApplies) return true;
    const worldPoint = new THREE.Vector3().fromBufferAttribute(position, found.index).applyMatrix4(found.points.matrixWorld);
    return sectionClipKeepsPoint(clip, nodeId, worldPoint);
  }

  if (kind === 'edge') {
    const groups = sidecar.edge_groups.filter((group) => group.entity_id === entityId);
    const line = findNodeLineSegments(nodeObject, nodeId);
    if (!line) return null;
    const position = line.geometry.getAttribute('position');
    if (!position) return null;
    const index = line.geometry.index;
    const totalCount = index ? index.count : position.count;
    if (!validateGroups(groups, 2, totalCount)) return null;
    if (!clipApplies) return true;

    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    for (const group of groups) {
      const end = group.first_index + group.index_count;
      for (let offset = group.first_index; offset + 1 < end; offset += 2) {
        const i0 = index ? index.getX(offset) : offset;
        const i1 = index ? index.getX(offset + 1) : offset + 1;
        if (i0 < 0 || i0 >= position.count || i1 < 0 || i1 >= position.count) return null;
        a.fromBufferAttribute(position, i0).applyMatrix4(line.matrixWorld);
        b.fromBufferAttribute(position, i1).applyMatrix4(line.matrixWorld);
        // A convex line segment intersects the closed half-space `s >= 0` iff at least one endpoint has `s >= 0`.
        if (
          clip.planeWorld.distanceToPoint(a) >= SECTION_GEOMETRY_PLANE_BIAS_M ||
          clip.planeWorld.distanceToPoint(b) >= SECTION_GEOMETRY_PLANE_BIAS_M
        ) {
          return true;
        }
      }
    }
    return false;
  }

  if (kind === 'face') {
    const groups = sidecar.face_groups.filter((group) => group.entity_id === entityId);
    const mesh = findNodeFaceMesh(nodeObject, nodeId);
    if (!mesh) return null;
    const position = mesh.geometry.getAttribute('position');
    if (!position) return null;
    const index = mesh.geometry.index;
    const totalCount = index ? index.count : position.count;
    if (!validateGroups(groups, 3, totalCount)) return null;
    if (!clipApplies) return true;

    const v = new THREE.Vector3();
    for (const group of groups) {
      const end = group.first_index + group.index_count;
      for (let offset = group.first_index; offset + 2 < end; offset += 3) {
        for (let k = 0; k < 3; k++) {
          const vi = index ? index.getX(offset + k) : offset + k;
          if (vi < 0 || vi >= position.count) return null;
          v.fromBufferAttribute(position, vi).applyMatrix4(mesh.matrixWorld);
          // A convex triangle intersects the closed half-space `s >= 0` iff at least one vertex has `s >= 0`.
          if (clip.planeWorld.distanceToPoint(v) >= SECTION_GEOMETRY_PLANE_BIAS_M) {
            return true;
          }
        }
      }
    }
    return false;
  }

  return null;
}
