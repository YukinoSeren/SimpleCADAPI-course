/** Two poses of one drawn part: where the assembly puts it, and where the explode view shows it.  Pure math.
 *
 * Column vectors, matrices apply right to left (docs/designs/zxr.md, section 3.4):
 * - A: the part's assembly placement, part-local CAD mm -> assembly-root CAD mm.
 * - F: CAD mm -> glTF metres, (x, y, z) -> (x, z, -y) / 1000 (`CAD_TO_GLTF`).
 * - B = F A F^-1: the assembled matrix of the part under the model root (`placementMatrix`).
 * - d: the display offset, assembly-root CAD axes, mm.  D = T(F d) B: the offset is applied on the LEFT, so a rotated
 *   parent never turns a root-axis offset a second time.
 * - R: modelRoot.matrixWorld, model root -> Three world.  The part is drawn with R D.
 *
 * Every pose is computed from B and the current d, never by adding frame-to-frame deltas, so animation, reversal and
 * reset cannot drift; a zero offset gives an exact copy of B. */

import * as THREE from 'three';

import { CAD_TO_GLTF, GLTF_TO_CAD } from './cad-three';

export type Vec3Mm = readonly [number, number, number];

/** A root-axis CAD offset (mm, a direction: w = 0) in glTF metres. */
export function offsetToGltf(offsetMm: Vec3Mm, target = new THREE.Vector3()): THREE.Vector3 {
  return target.set(offsetMm[0] / 1000, offsetMm[2] / 1000, -offsetMm[1] / 1000);
}

export function isZeroOffset(offsetMm: Vec3Mm): boolean {
  return offsetMm[0] === 0 && offsetMm[1] === 0 && offsetMm[2] === 0;
}

/** D = T(F d) B.  B is affine, so the product only adds F d to B's translation; the linear part is B's, bit for bit. */
export function displayMatrix(assembled: THREE.Matrix4, offsetMm: Vec3Mm, target = new THREE.Matrix4()): THREE.Matrix4 {
  target.copy(assembled);
  if (isZeroOffset(offsetMm)) return target;
  const shift = offsetToGltf(offsetMm);
  const e = target.elements;
  e[12] += shift.x;
  e[13] += shift.y;
  e[14] += shift.z;
  return target;
}

/** The matrices of one part at one moment.  Fresh copies: a later change of the scene does not reach them. */
export type InspectionPose = {
  /** B: assembled, model-root-local glTF metres. */
  readonly assembled: THREE.Matrix4;
  /** D: displayed (with the explode offset), model-root-local glTF metres. */
  readonly display: THREE.Matrix4;
  /** R: model root -> Three world. */
  readonly root: THREE.Matrix4;
  readonly offsetMm: Vec3Mm;
};

export function inspectionPose(assembled: THREE.Matrix4, offsetMm: Vec3Mm, rootWorld: THREE.Matrix4): InspectionPose {
  return {
    assembled: assembled.clone(),
    display: displayMatrix(assembled, offsetMm),
    root: rootWorld.clone(),
    offsetMm: [offsetMm[0], offsetMm[1], offsetMm[2]],
  };
}

/** H = R D F: part-local CAD mm -> Three world metres (what the part is drawn with, in CAD units). */
export function localCadToWorldMatrix(pose: InspectionPose, target = new THREE.Matrix4()): THREE.Matrix4 {
  return target.multiplyMatrices(pose.root, pose.display).multiply(CAD_TO_GLTF);
}

export type PoseHit = {
  /** The point in the part's mesh-local glTF metres. */
  localGltf: THREE.Vector3;
  /** The point in the part's own CAD mm (F^-1 p). */
  localCadMm: THREE.Vector3;
  /** Where the point is in the real assembly, root CAD mm (F^-1 B p): no explode offset. */
  assembledCadMm: THREE.Vector3;
  /** Where the point is shown, root CAD mm (F^-1 D p): assembled + offset. */
  displayCadMm: THREE.Vector3;
};

const EPSILON_DET = 1e-30;

/** Map a Three world point on the drawn part back to its local and assembled positions.  null for a singular pose. */
export function worldPointToPose(pose: InspectionPose, worldPoint: THREE.Vector3): PoseHit | null {
  const drawn = new THREE.Matrix4().multiplyMatrices(pose.root, pose.display);
  if (!(Math.abs(drawn.determinant()) > EPSILON_DET)) return null;
  const localGltf = worldPoint.clone().applyMatrix4(drawn.invert());
  return {
    localGltf,
    localCadMm: localGltf.clone().applyMatrix4(GLTF_TO_CAD),
    assembledCadMm: localGltf.clone().applyMatrix4(pose.assembled).applyMatrix4(GLTF_TO_CAD),
    displayCadMm: localGltf.clone().applyMatrix4(pose.display).applyMatrix4(GLTF_TO_CAD),
  };
}

/** A part-local CAD point (mm) where it is drawn now, in Three world metres. */
export function localCadPointToWorld(pose: InspectionPose, pointMm: Vec3Mm): THREE.Vector3 {
  return new THREE.Vector3(pointMm[0], pointMm[1], pointMm[2]).applyMatrix4(localCadToWorldMatrix(pose));
}

/** A part-local CAD point (mm) in the real assembly, root CAD mm (A l): the explode offset plays no part. */
export function localCadPointToAssembled(pose: InspectionPose, pointMm: Vec3Mm): THREE.Vector3 {
  return new THREE.Vector3(pointMm[0], pointMm[1], pointMm[2])
    .applyMatrix4(CAD_TO_GLTF)
    .applyMatrix4(pose.assembled)
    .applyMatrix4(GLTF_TO_CAD);
}

/** A part-local CAD point (mm) where the assembly puts it (no explode offset), in Three world metres:
 * root × assembled × CAD_TO_GLTF.  Used to pre-check an import against the post-reset assembled state. */
export function localCadPointToAssembledWorld(pose: InspectionPose, pointMm: Vec3Mm): THREE.Vector3 {
  return new THREE.Vector3(pointMm[0], pointMm[1], pointMm[2])
    .applyMatrix4(CAD_TO_GLTF)
    .applyMatrix4(pose.assembled)
    .applyMatrix4(pose.root);
}

/** A part-local CAD normal in Three world: the inverse transpose of H's linear part, normalised.  null if singular. */
export function localCadNormalToWorld(pose: InspectionPose, normal: Vec3Mm): THREE.Vector3 | null {
  const h = localCadToWorldMatrix(pose);
  if (!(Math.abs(h.determinant()) > EPSILON_DET)) return null;
  const n = new THREE.Vector3(normal[0], normal[1], normal[2]).applyMatrix3(new THREE.Matrix3().getNormalMatrix(h));
  return n.lengthSq() > 0 ? n.normalize() : null;
}

/** A Three world normal on the drawn part as a part-local CAD normal (the inverse of `localCadNormalToWorld`). */
export function worldNormalToLocalCad(pose: InspectionPose, normal: THREE.Vector3): THREE.Vector3 | null {
  const h = localCadToWorldMatrix(pose);
  if (!(Math.abs(h.determinant()) > EPSILON_DET)) return null;
  const n = normal.clone().applyMatrix3(new THREE.Matrix3().getNormalMatrix(h.invert()));
  return n.lengthSq() > 0 ? n.normalize() : null;
}
