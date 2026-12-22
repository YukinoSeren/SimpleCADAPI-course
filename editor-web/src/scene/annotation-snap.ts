/** Put a saved annotation anchor back onto the current tessellation of its own entity, for the occlusion sightline only.
 *
 * The saved part-local CAD anchor stays unchanged.  The mesh of a face or the polyline of an edge gets denser when the
 * viewport refines its level of detail, so the drawn surface moves by up to the coarsest chord tolerance
 * (`LOD_LEVELS[0].linear`) around the saved anchor.  Casting the sightline from the nearest point on the *current*
 * entity (face triangles of the same entityId, or segments of the same edge polyline) removes that chord offset without
 * weakening the strict same-depth comparison; vertex anchors are the same point at every level and need no snapping.
 * If the nearest point is farther than the coarsest tolerance, or the entity geometry cannot be confirmed, the saved
 * anchor is used unchanged. */

import * as THREE from 'three';

import { GLTF_TO_CAD } from './cad-three';
import { LOD_LEVELS } from './lod';
import type { EntitySidecar, FaceGroup } from './scene2';

export type AnchorSnapKind = 'face' | 'edge';

export type LocalCadPointMm = readonly [number, number, number];

export type AnchorSnapInput = {
  readonly nodeObject: THREE.Object3D | undefined;
  readonly nodeId: string;
  readonly sidecar: EntitySidecar | null;
  readonly kind: AnchorSnapKind;
  readonly entityId: string;
  readonly anchorLocalCadMm: LocalCadPointMm;
  readonly toleranceMm?: number;
};

function isDifferentNodeSubtree(child: THREE.Object3D, root: THREE.Object3D, nodeId: string): boolean {
  return child !== root && typeof child.userData.nodeId === 'string' && child.userData.nodeId !== nodeId;
}

function findFaceMesh(nodeObject: THREE.Object3D, nodeId: string): THREE.Mesh | null {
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

function findEdgeLines(nodeObject: THREE.Object3D, nodeId: string): THREE.LineSegments | null {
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

/** Geometry-local glTF to the node's own part-local CAD mm (relative to `nodeObject`, so any placement is cancelled). */
function nodeLocalToCadMm(nodeObject: THREE.Object3D, geometryOwner: THREE.Object3D): THREE.Matrix4 | null {
  nodeObject.updateWorldMatrix(true, true);
  const inverse = nodeObject.matrixWorld.clone().invert();
  if (!Number.isFinite(inverse.determinant()) || Math.abs(inverse.determinant()) < 1e-30) return null;
  return new THREE.Matrix4().multiplyMatrices(inverse, geometryOwner.matrixWorld).multiply(GLTF_TO_CAD);
}

function closestPointOnSegment(p: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3, target: THREE.Vector3): THREE.Vector3 {
  const ab = b.clone().sub(a);
  const lengthSq = ab.lengthSq();
  const t = lengthSq > 0 ? Math.min(1, Math.max(0, p.clone().sub(a).dot(ab) / lengthSq)) : 0;
  return target.copy(a).addScaledVector(ab, t);
}

/** Closest point on triangle abc to p (Ericson, Real-Time Collision Detection), with a segment fallback when degenerate. */
function closestPointOnTriangle(
  p: THREE.Vector3,
  a: THREE.Vector3,
  b: THREE.Vector3,
  c: THREE.Vector3,
  target: THREE.Vector3,
): THREE.Vector3 {
  const ab = b.clone().sub(a);
  const ac = c.clone().sub(a);
  const ap = p.clone().sub(a);
  const d1 = ab.dot(ap);
  const d2 = ac.dot(ap);
  if (d1 <= 0 && d2 <= 0) return target.copy(a);
  const bp = p.clone().sub(b);
  const d3 = ab.dot(bp);
  const d4 = ac.dot(bp);
  if (d3 >= 0 && d4 <= d3) return target.copy(b);
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    return target.copy(a).addScaledVector(ab, d1 / (d1 - d3));
  }
  const cp = p.clone().sub(c);
  const d5 = ab.dot(cp);
  const d6 = ac.dot(cp);
  if (d6 >= 0 && d5 <= d6) return target.copy(c);
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    return target.copy(a).addScaledVector(ac, d2 / (d2 - d6));
  }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    return target.copy(b).addScaledVector(c.clone().sub(b), (d4 - d3) / (d4 - d3 + d5 - d6));
  }
  const denom = va + vb + vc;
  if (!(denom > 0)) {
    // Degenerate triangle: nearest point is on one of its edges.
    const abPoint = closestPointOnSegment(p, a, b, new THREE.Vector3());
    const acPoint = closestPointOnSegment(p, a, c, new THREE.Vector3());
    const bcPoint = closestPointOnSegment(p, b, c, new THREE.Vector3());
    let best = abPoint;
    if (acPoint.distanceToSquared(p) < best.distanceToSquared(p)) best = acPoint;
    if (bcPoint.distanceToSquared(p) < best.distanceToSquared(p)) best = bcPoint;
    return target.copy(best);
  }
  const v = vb / denom;
  const w = vc / denom;
  return target.copy(a).addScaledVector(ab, v).addScaledVector(ac, w);
}

function validGroup(group: FaceGroup, stride: number, totalCount: number): boolean {
  return Number.isInteger(group.first_index) && Number.isInteger(group.index_count)
    && group.first_index >= 0 && group.index_count >= stride && group.index_count % stride === 0
    && group.first_index + group.index_count <= totalCount;
}

/** Nearest point on the same entity's current faces or edge polyline within `LOD_LEVELS[0].linear` (mm); otherwise
 * the saved anchor, still in part-local CAD mm.  Never mutates `anchorLocalCadMm`. */
export function snapAnchorToEntityMesh(input: AnchorSnapInput): LocalCadPointMm {
  const { nodeObject, nodeId, sidecar, kind, entityId, anchorLocalCadMm } = input;
  if (!nodeObject || !sidecar) return anchorLocalCadMm;
  const anchor = new THREE.Vector3(anchorLocalCadMm[0], anchorLocalCadMm[1], anchorLocalCadMm[2]);
  if (!Number.isFinite(anchor.x) || !Number.isFinite(anchor.y) || !Number.isFinite(anchor.z)) return anchorLocalCadMm;
  const tolerance = input.toleranceMm ?? LOD_LEVELS[0].linear;
  const toleranceSq = tolerance * tolerance;
  let best: THREE.Vector3 | null = null;
  let bestDistSq = Infinity;
  const consider = (candidate: THREE.Vector3): void => {
    const distanceSq = candidate.distanceToSquared(anchor);
    if (distanceSq < bestDistSq) {
      bestDistSq = distanceSq;
      best = best ? best.copy(candidate) : candidate.clone();
    }
  };

  if (kind === 'face') {
    const groups = sidecar.face_groups.filter((group) => group.entity_id === entityId);
    const mesh = findFaceMesh(nodeObject, nodeId);
    if (!groups.length || !mesh) return anchorLocalCadMm;
    const position = mesh.geometry.getAttribute('position');
    const index = mesh.geometry.index;
    if (!position) return anchorLocalCadMm;
    const totalCount = index ? index.count : position.count;
    const toCad = nodeLocalToCadMm(nodeObject, mesh);
    if (!toCad) return anchorLocalCadMm;
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const c = new THREE.Vector3();
    const closest = new THREE.Vector3();
    const read = (vi: number, target: THREE.Vector3): boolean => {
      if (!Number.isInteger(vi) || vi < 0 || vi >= position.count) return false;
      target.fromBufferAttribute(position, vi).applyMatrix4(toCad);
      return true;
    };
    for (const group of groups) {
      if (!validGroup(group, 3, totalCount)) continue;
      const end = group.first_index + group.index_count;
      for (let offset = group.first_index; offset + 2 < end; offset += 3) {
        const i0 = index ? index.getX(offset) : offset;
        const i1 = index ? index.getX(offset + 1) : offset + 1;
        const i2 = index ? index.getX(offset + 2) : offset + 2;
        if (!read(i0, a) || !read(i1, b) || !read(i2, c)) continue;
        closestPointOnTriangle(anchor, a, b, c, closest);
        consider(closest);
      }
    }
  } else {
    const groups = sidecar.edge_groups.filter((group) => group.entity_id === entityId);
    const line = findEdgeLines(nodeObject, nodeId);
    if (!groups.length || !line) return anchorLocalCadMm;
    const position = line.geometry.getAttribute('position');
    const index = line.geometry.index;
    if (!position) return anchorLocalCadMm;
    const totalCount = index ? index.count : position.count;
    const toCad = nodeLocalToCadMm(nodeObject, line);
    if (!toCad) return anchorLocalCadMm;
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const closest = new THREE.Vector3();
    const read = (vi: number, target: THREE.Vector3): boolean => {
      if (!Number.isInteger(vi) || vi < 0 || vi >= position.count) return false;
      target.fromBufferAttribute(position, vi).applyMatrix4(toCad);
      return true;
    };
    for (const group of groups) {
      if (!validGroup(group, 2, totalCount)) continue;
      const end = group.first_index + group.index_count;
      for (let offset = group.first_index; offset + 1 < end; offset += 2) {
        const i0 = index ? index.getX(offset) : offset;
        const i1 = index ? index.getX(offset + 1) : offset + 1;
        if (!read(i0, a) || !read(i1, b)) continue;
        closestPointOnSegment(anchor, a, b, closest);
        consider(closest);
      }
    }
  }

  if (!best || !(bestDistSq <= toleranceSq + 1e-12)) return anchorLocalCadMm;
  const snapped = best as THREE.Vector3;
  return Object.freeze([snapped.x, snapped.y, snapped.z] as const);
}
