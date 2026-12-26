/** Annotation anchors: pure coordinate conversions between a part-local CAD point, the display pose, the Three
 * world and the viewport's CSS pixels.
 *
 * The pose math is E-01's (`scene/explode-pose.ts`): H = R D F maps part-local CAD mm to Three world metres, and
 * the offset is applied on the left of B so a rotated parent never turns it twice.  The camera state is IA-03's
 * (`CameraState`): a missing projection is perspective, and orthographic framing matches the renderer's
 * `applyOrthographic` (half height = eye-to-target distance * tan(fov / 2)).  Screen coordinates are CSS pixels:
 * canvas-local (`x`, `y`) and page coordinates with the viewport offset added (`cssX`, `cssY`). */

import * as THREE from 'three';

import { CAD_TO_GLTF, GLTF_TO_CAD } from '../scene/cad-three';
import { installProjectionSwitch } from '../scene/camera-projection';
import { localCadPointToWorld, worldPointToPose, type InspectionPose, type Vec3Mm } from '../scene/explode-pose';
import type { CameraState } from '../scene/renderer';

const EPSILON_DET = 1e-30;

export type Viewport = {
  readonly width: number;
  readonly height: number;
  /** CSS pixel offset of the canvas inside the page (`getBoundingClientRect().left/top`). */
  readonly left?: number;
  readonly top?: number;
};

export type ScreenPoint = {
  /** CSS pixels from the canvas's own top-left corner. */
  readonly x: number;
  readonly y: number;
  /** CSS pixels in the page (the viewport offset included). */
  readonly cssX: number;
  readonly cssY: number;
  /** Clip-space depth, passed back to `unprojectScreenToWorld` / `screenToLocalCad`. */
  readonly ndcZ: number;
};

// -- local CAD <-> display CAD / world ---------------------------------------------------------

function isInvertible(matrix: THREE.Matrix4): boolean {
  return Math.abs(matrix.determinant()) > EPSILON_DET;
}

/** A part-local CAD point (mm) where the display pose draws it, in root CAD mm (the explode offset included). */
export function localCadToDisplayCad(pose: InspectionPose, pointMm: Vec3Mm): THREE.Vector3 | null {
  if (!isInvertible(pose.display)) return null;
  return new THREE.Vector3(pointMm[0], pointMm[1], pointMm[2])
    .applyMatrix4(CAD_TO_GLTF)
    .applyMatrix4(pose.display)
    .applyMatrix4(GLTF_TO_CAD);
}

/** A display-position CAD point (root CAD mm) back to the part-local CAD point (mm). */
export function displayCadToLocalCad(pose: InspectionPose, displayMm: Vec3Mm): THREE.Vector3 | null {
  if (!isInvertible(pose.display)) return null;
  return new THREE.Vector3(displayMm[0], displayMm[1], displayMm[2])
    .applyMatrix4(CAD_TO_GLTF)
    .applyMatrix4(pose.display.clone().invert())
    .applyMatrix4(GLTF_TO_CAD);
}

/** A part-local CAD point (mm) in Three world metres: H = R D F. */
export function localCadToWorld(pose: InspectionPose, pointMm: Vec3Mm): THREE.Vector3 {
  return localCadPointToWorld(pose, pointMm);
}

/** A Three world point (metres) on the drawn part back to the part-local CAD point (mm). */
export function worldToLocalCad(pose: InspectionPose, worldPoint: THREE.Vector3): THREE.Vector3 | null {
  return worldPointToPose(pose, worldPoint)?.localCadMm ?? null;
}

/** A display-position CAD point (root CAD mm) in Three world metres: world = R F display. */
export function displayCadToWorld(pose: InspectionPose, displayMm: Vec3Mm): THREE.Vector3 {
  return new THREE.Vector3(displayMm[0], displayMm[1], displayMm[2])
    .applyMatrix4(CAD_TO_GLTF)
    .applyMatrix4(pose.root);
}

/** A Three world point (metres) in the root CAD display frame (mm, explode offset included). */
export function worldToDisplayCad(pose: InspectionPose, worldPoint: THREE.Vector3): THREE.Vector3 | null {
  if (!isInvertible(pose.root)) return null;
  return worldPoint.clone().applyMatrix4(pose.root.clone().invert()).applyMatrix4(GLTF_TO_CAD);
}

// -- camera and CSS pixel projection -----------------------------------------------------------

/** The trackball's eye-to-target distance bounds; a saved camera outside them renders at the clamped distance. */
export type DistanceClamp = { readonly min: number; readonly max: number };

/** Build a Three camera at the saved state.  Orthographic uses the renderer's framing, carries the renderer's
 *  orthographic mark and installs its projection switch, so a later `updateProjectionMatrix()` keeps the framing. */
export function cameraFromState(
  state: CameraState,
  viewport?: { readonly width: number; readonly height: number },
  distanceClamp?: DistanceClamp,
): THREE.PerspectiveCamera {
  const width = viewport?.width ?? state.width;
  const height = viewport?.height ?? state.height;
  if (!(width > 0) || !(height > 0)) throw new RangeError('viewport width and height must be positive');
  let position = new THREE.Vector3(state.position[0], state.position[1], state.position[2]);
  const target = new THREE.Vector3(state.target[0], state.target[1], state.target[2]);
  const up = new THREE.Vector3(state.up[0], state.up[1], state.up[2]).normalize();
  // The trackball clamps the eye-to-target distance to the controller's bounds; a saved camera outside them renders at
  // the clamped distance, so the projection must be framed there too (an orthographic frame scales with the distance).
  if (distanceClamp) {
    const direction = position.clone().sub(target);
    const distance = direction.length();
    if (distance > 0) {
      const clamped = THREE.MathUtils.clamp(distance, distanceClamp.min, distanceClamp.max);
      if (clamped !== distance) position = target.clone().add(direction.normalize().multiplyScalar(clamped));
    }
  }
  const distance = position.distanceTo(target);
  const near = Math.max(distance * 1e-3, 1e-5);
  const far = Math.max(distance * 1e4, 10);

  const camera = new THREE.PerspectiveCamera(state.fov_deg, width / height, near, far);
  installProjectionSwitch(camera, () => camera.position.distanceTo(target));
  camera.position.copy(position);
  camera.up.copy(up);
  camera.lookAt(target);
  camera.updateMatrixWorld(true);
  camera.userData.orthographic = state.projection === 'orthographic';
  camera.updateProjectionMatrix();
  return camera;
}

export type UsableCameraInput = {
  readonly position: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly up: readonly [number, number, number];
  readonly fov_deg: number;
  readonly projection?: 'perspective' | 'orthographic';
  readonly width: number;
  readonly height: number;
};

/** Whether the saved camera produces finite, invertible projection/view matrices in the viewport renderer. */
export function cameraProjectionUsable(
  state: UsableCameraInput,
  distanceClamp?: DistanceClamp,
): boolean {
  try {
    const camera = cameraFromState({
      position: [state.position[0], state.position[1], state.position[2]],
      target: [state.target[0], state.target[1], state.target[2]],
      up: [state.up[0], state.up[1], state.up[2]],
      fov_deg: state.fov_deg,
      projection: state.projection ?? 'perspective',
      width: state.width,
      height: state.height,
    }, { width: state.width, height: state.height }, distanceClamp);
    camera.updateMatrixWorld(true);
    camera.updateProjectionMatrix();
    // The renderer uploads matrices as Float32: an element that is finite in double but overflows to Infinity (or
    // underflows to zero where it must be non-zero) in Float32 produces a blank viewport or non-finite SVG maths.
    const finiteInRenderPrecision = (matrix: THREE.Matrix4): boolean => matrix.elements.every(
      (value) => Number.isFinite(value) && Number.isFinite(Math.fround(value)),
    );
    const matrices = [camera.matrixWorld, camera.matrixWorldInverse, camera.projectionMatrix, camera.projectionMatrixInverse];
    if (!matrices.every(finiteInRenderPrecision)) return false;
    const inverse = new THREE.Matrix4().copy(camera.projectionMatrix).invert();
    if (!finiteInRenderPrecision(inverse)) return false;
    const product = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, inverse);
    const identity = new THREE.Matrix4();
    if (!finiteInRenderPrecision(product)) return false;
    return product.elements.every((value, index) => Math.abs(value - identity.elements[index]) <= 1e-6);
  } catch {
    return false;
  }
}

/** Whether every *worldPoints* (Three world metres) projects to a finite, Float32-representable screen position at the
 * controller-constrained camera.  A point at or behind the camera plane is not drawn (the presentation layer hides it,
 * see `frameWorldToClientCss`), so it is not a reason to refuse; an annotation that merely falls outside the viewport
 * stays finite and is allowed.  Only a point that IS drawn and whose screen coordinate overflows the renderer's Float32
 * precision (a blank viewport or an empty SVG path) is refused. */
export function cameraProjectsWorldPoints(
  state: UsableCameraInput,
  distanceClamp: DistanceClamp | undefined,
  worldPoints: readonly (readonly [number, number, number])[],
): boolean {
  try {
    const width = Math.max(1, Math.round(state.width));
    const height = Math.max(1, Math.round(state.height));
    const camera = cameraFromState({
      position: [state.position[0], state.position[1], state.position[2]],
      target: [state.target[0], state.target[1], state.target[2]],
      up: [state.up[0], state.up[1], state.up[2]],
      fov_deg: state.fov_deg,
      projection: state.projection ?? 'perspective',
      width,
      height,
    }, { width, height }, distanceClamp);
    camera.updateMatrixWorld(true);
    camera.updateProjectionMatrix();
    for (const point of worldPoints) {
      // Clip-space transform without the perspective divide, exactly as the frame presenter does: a point at or behind
      // the near plane (w <= 0) was never drawn, so skip it instead of dividing by zero and refusing a valid record.
      const clip = new THREE.Vector4(point[0], point[1], point[2], 1)
        .applyMatrix4(camera.matrixWorldInverse)
        .applyMatrix4(camera.projectionMatrix);
      if (!(clip.w > 0)) continue;
      const x = clip.x / clip.w;
      const y = clip.y / clip.w;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
      const screenX = ((x + 1) / 2) * width;
      const screenY = ((1 - y) / 2) * height;
      if (!Number.isFinite(Math.fround(screenX)) || !Number.isFinite(Math.fround(screenY))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Project a Three world point (metres) to CSS pixels.  The camera's matrices must be current. */
export function projectWorldToScreen(
  camera: THREE.Camera,
  worldPoint: THREE.Vector3,
  viewport: Viewport,
): ScreenPoint {
  if (!(viewport.width > 0) || !(viewport.height > 0)) throw new RangeError('viewport width and height must be positive');
  const ndc = worldPoint.clone().project(camera);
  const x = ((ndc.x + 1) / 2) * viewport.width;
  const y = ((1 - ndc.y) / 2) * viewport.height;
  const left = viewport.left ?? 0;
  const top = viewport.top ?? 0;
  return Object.freeze({ x, y, cssX: left + x, cssY: top + y, ndcZ: ndc.z });
}

/** A canvas-local CSS pixel position plus its clip-space depth back to a Three world point (metres). */
export function unprojectScreenToWorld(
  camera: THREE.Camera,
  screen: { readonly x: number; readonly y: number },
  ndcZ: number,
  viewport: Viewport,
): THREE.Vector3 {
  if (!(viewport.width > 0) || !(viewport.height > 0)) throw new RangeError('viewport width and height must be positive');
  const ndc = new THREE.Vector3(
    (screen.x / viewport.width) * 2 - 1,
    1 - (screen.y / viewport.height) * 2,
    ndcZ,
  );
  return ndc.unproject(camera);
}

/** A local CAD anchor (mm) through the display pose to canvas/page CSS pixels; `viewport` defaults to the saved size. */
export function projectAnchorToScreen(
  pose: InspectionPose,
  pointMm: Vec3Mm,
  cameraState: CameraState,
  viewport?: Viewport,
): ScreenPoint {
  const rect: Viewport = viewport ?? { width: cameraState.width, height: cameraState.height };
  const camera = cameraFromState(cameraState, { width: rect.width, height: rect.height });
  return projectWorldToScreen(camera, localCadToWorld(pose, pointMm), rect);
}

/** A canvas-local CSS pixel position plus depth back to the part-local CAD anchor (mm). */
export function screenToLocalCad(
  pose: InspectionPose,
  camera: THREE.Camera,
  screen: { readonly x: number; readonly y: number },
  ndcZ: number,
  viewport: Viewport,
): THREE.Vector3 | null {
  const world = unprojectScreenToWorld(camera, screen, ndcZ, viewport);
  return worldToLocalCad(pose, world);
}
