import { describe, expect, it } from 'vitest';
import * as THREE from 'three';

import { placementMatrix } from '../scene/cad-three';
import { isOrthographic } from '../scene/camera-projection';
import type { Vec3Mm } from '../scene/explode-pose';
import { inspectionPose } from '../scene/explode-pose';
import type { CameraState } from '../scene/renderer';
import {
  cameraFromState,
  cameraProjectionUsable,
  cameraProjectsWorldPoints,
  displayCadToLocalCad,
  displayCadToWorld,
  localCadToDisplayCad,
  localCadToWorld,
  projectAnchorToScreen,
  projectWorldToScreen,
  screenToLocalCad,
  unprojectScreenToWorld,
  worldToDisplayCad,
  worldToLocalCad,
  type Viewport,
} from './annotation-anchor';

const near = (v: THREE.Vector3, expected: Vec3Mm, digits = 9) => {
  expect(v.x).toBeCloseTo(expected[0], digits);
  expect(v.y).toBeCloseTo(expected[1], digits);
  expect(v.z).toBeCloseTo(expected[2], digits);
};

/** R as BRepRenderer builds it: modelRoot.rotation.x = PI / 2. */
function modelRootWorld(): THREE.Matrix4 {
  const root = new THREE.Object3D();
  root.rotation.x = Math.PI / 2;
  root.updateMatrixWorld(true);
  return root.matrixWorld.clone();
}

/** A part under a sub-assembly turned +90 degrees about CAD Z, moved by (0, 7, 11) mm. */
const ROTATED_PARENT = placementMatrix({
  origin: [14, 5, 0],
  x_axis: [0, 1, 0],
  y_axis: [-1, 0, 0],
  z_axis: [0, 0, 1],
});
const LOCAL: Vec3Mm = [15, 2, 30];
const OFFSET: Vec3Mm = [0, 7, 11];
const pose = inspectionPose(ROTATED_PARENT, OFFSET, modelRootWorld());

const CAMERA: CameraState = {
  position: [0, 0, 5],
  target: [0, 0, 0],
  up: [0, 1, 0],
  fov_deg: 90,
  projection: 'perspective',
  width: 800,
  height: 600,
};
const VIEWPORT: Viewport = { width: 800, height: 600 };

/** Independent pinhole formula for the simple test camera (looking down -Z, 90 degree FOV, 4:3). */
function expectedPerspectivePixel(world: THREE.Vector3): { x: number; y: number } {
  const depth = CAMERA.position[2] - world.z;
  const halfHeight = depth * Math.tan(THREE.MathUtils.degToRad(CAMERA.fov_deg / 2));
  const halfWidth = halfHeight * (CAMERA.width / CAMERA.height);
  const ndcX = world.x / halfWidth;
  const ndcY = world.y / halfHeight;
  return {
    x: ((ndcX + 1) / 2) * CAMERA.width,
    y: ((1 - ndcY) / 2) * CAMERA.height,
  };
}

describe('local CAD anchor and the display pose', () => {
  it('round-trips a local point through the display pose under a rotated parent and offset', () => {
    const display = localCadToDisplayCad(pose, LOCAL);
    expect(display).not.toBeNull();
    near(display!, [12, 27, 41], 9);

    const back = displayCadToLocalCad(pose, [display!.x, display!.y, display!.z]);
    expect(back).not.toBeNull();
    expect(back!.distanceTo(new THREE.Vector3(...LOCAL))).toBeLessThanOrEqual(1e-6);
  });

  it('round-trips local -> world -> local within 1e-6 mm', () => {
    const world = localCadToWorld(pose, LOCAL);
    near(world, [0.012, 0.027, 0.041], 12);

    const local = worldToLocalCad(pose, world);
    expect(local).not.toBeNull();
    expect(local!.distanceTo(new THREE.Vector3(...LOCAL))).toBeLessThanOrEqual(1e-6);
  });

  it('converts between the display CAD point and the Three world point', () => {
    const world = displayCadToWorld(pose, [12, 27, 41]);
    near(world, [0.012, 0.027, 0.041], 12);

    const display = worldToDisplayCad(pose, world);
    expect(display).not.toBeNull();
    near(display!, [12, 27, 41], 9);
  });

  it('returns null for a singular pose', () => {
    const singular = inspectionPose(new THREE.Matrix4().makeScale(0, 1, 1), [0, 0, 0], modelRootWorld());
    expect(localCadToDisplayCad(singular, LOCAL)).toBeNull();
    expect(displayCadToLocalCad(singular, [12, 27, 41])).toBeNull();
    expect(worldToLocalCad(singular, new THREE.Vector3(0.012, 0.027, 0.041))).toBeNull();

    const singularRoot = inspectionPose(ROTATED_PARENT, OFFSET, new THREE.Matrix4().makeScale(0, 1, 1));
    expect(worldToDisplayCad(singularRoot, new THREE.Vector3(0.012, 0.027, 0.041))).toBeNull();
  });
});

describe('anchor projection to CSS pixels', () => {
  it('projects a world point within 2 CSS px of the pinhole reference', () => {
    const world = localCadToWorld(pose, LOCAL);
    const point = projectWorldToScreen(cameraFromState(CAMERA), world, VIEWPORT);
    const expected = expectedPerspectivePixel(world);

    expect(Math.hypot(point.x - expected.x, point.y - expected.y)).toBeLessThanOrEqual(2);
  });

  it('keeps canvas coordinates and adds a non-zero viewport offset to page CSS coordinates', () => {
    const offsetViewport: Viewport = { width: 800, height: 600, left: 120, top: 80 };
    const world = localCadToWorld(pose, LOCAL);
    const camera = cameraFromState(CAMERA);
    const canvas = projectWorldToScreen(camera, world, VIEWPORT);
    const page = projectWorldToScreen(camera, world, offsetViewport);

    expect(page.x).toBeCloseTo(canvas.x, 9);
    expect(page.y).toBeCloseTo(canvas.y, 9);
    expect(page.cssX - page.x).toBeCloseTo(120, 9);
    expect(page.cssY - page.y).toBeCloseTo(80, 9);
  });

  it('projects a local anchor through the pose to canvas CSS coordinates within 2 px', () => {
    const offsetViewport: Viewport = { width: 800, height: 600, left: 120, top: 80 };
    const screen = projectAnchorToScreen(pose, LOCAL, CAMERA, offsetViewport);
    expect(screen).not.toBeNull();
    const world = localCadToWorld(pose, LOCAL);
    const expected = expectedPerspectivePixel(world);

    expect(Math.hypot(screen!.x - expected.x, screen!.y - expected.y)).toBeLessThanOrEqual(2);
    expect(Math.hypot(screen!.cssX - (expected.x + 120), screen!.cssY - (expected.y + 80))).toBeLessThanOrEqual(2);
  });

  it('projects orthographically with the same framing the renderer uses and defaults to perspective', () => {
    const world = localCadToWorld(pose, LOCAL);
    const orthoState: CameraState = { ...CAMERA, projection: 'orthographic' };
    const ortho = projectWorldToScreen(cameraFromState(orthoState), world, VIEWPORT);
    const distance = new THREE.Vector3(...CAMERA.position).distanceTo(new THREE.Vector3(...CAMERA.target));
    const halfHeight = distance * Math.tan(THREE.MathUtils.degToRad(CAMERA.fov_deg / 2));
    const halfWidth = halfHeight * (CAMERA.width / CAMERA.height);
    const expectedX = ((world.x / halfWidth) + 1) / 2 * CAMERA.width;
    const expectedY = (1 - (world.y / halfHeight)) / 2 * CAMERA.height;
    expect(Math.hypot(ortho.x - expectedX, ortho.y - expectedY)).toBeLessThanOrEqual(2);

    const missing: CameraState = { ...CAMERA, projection: undefined };
    const withDefault = projectWorldToScreen(cameraFromState(missing), world, VIEWPORT);
    const perspective = projectWorldToScreen(cameraFromState(CAMERA), world, VIEWPORT);
    expect(withDefault.x).toBeCloseTo(perspective.x, 9);
    expect(withDefault.y).toBeCloseTo(perspective.y, 9);
  });

  it('keeps orthographic framing and its projection mark when the projection is refreshed', () => {
    const orthoState: CameraState = {
      position: [0.12, -0.09, 0.19],
      target: [0.015, 0.02, 0.03],
      up: [0, 0, 1],
      fov_deg: 42,
      projection: 'orthographic',
      width: 800,
      height: 600,
    };
    const world = new THREE.Vector3(0.04, 0.03, 0.06);
    const camera = cameraFromState(orthoState);
    expect(isOrthographic(camera)).toBe(true);
    const before = projectWorldToScreen(camera, world, VIEWPORT);

    camera.updateProjectionMatrix();

    expect(isOrthographic(camera)).toBe(true);
    const after = projectWorldToScreen(camera, world, VIEWPORT);
    expect(Math.hypot(after.x - before.x, after.y - before.y)).toBeLessThanOrEqual(2);
  });

  it('keeps perspective and default-projection framing when the projection is refreshed', () => {
    const world = new THREE.Vector3(0.04, 0.03, 0.06);
    for (const state of [CAMERA, { ...CAMERA, projection: undefined }]) {
      const camera = cameraFromState(state);
      expect(isOrthographic(camera)).toBe(false);
      const before = projectWorldToScreen(camera, world, VIEWPORT);

      camera.updateProjectionMatrix();

      expect(isOrthographic(camera)).toBe(false);
      const after = projectWorldToScreen(camera, world, VIEWPORT);
      expect(Math.hypot(after.x - before.x, after.y - before.y)).toBeLessThanOrEqual(2);
    }
  });

  it('round-trips screen and depth back to the local anchor within 1e-6 mm and 2 CSS px', () => {
    const camera = cameraFromState(CAMERA);
    const screen = projectAnchorToScreen(pose, LOCAL, CAMERA, VIEWPORT)!;
    const world = unprojectScreenToWorld(camera, screen, screen.ndcZ, VIEWPORT);
    const projectedAgain = projectWorldToScreen(camera, world, VIEWPORT);
    expect(Math.hypot(projectedAgain.x - screen.x, projectedAgain.y - screen.y)).toBeLessThanOrEqual(2);

    const local = screenToLocalCad(pose, camera, screen, screen.ndcZ, VIEWPORT);
    expect(local).not.toBeNull();
    expect(local!.distanceTo(new THREE.Vector3(...LOCAL))).toBeLessThanOrEqual(1e-6);
  });

  it('moves only the anchor of the node whose display pose changed', () => {
    const poseAssembled = inspectionPose(ROTATED_PARENT, [0, 0, 0], modelRootWorld());
    const poseMoved = inspectionPose(ROTATED_PARENT, OFFSET, modelRootWorld());
    const poseOtherNode = inspectionPose(ROTATED_PARENT, [0, 0, 0], modelRootWorld());

    const before = projectAnchorToScreen(poseAssembled, LOCAL, CAMERA, VIEWPORT)!;
    const after = projectAnchorToScreen(poseMoved, LOCAL, CAMERA, VIEWPORT)!;
    const other = projectAnchorToScreen(poseOtherNode, LOCAL, CAMERA, VIEWPORT)!;

    expect(other.x).toBe(before.x);
    expect(other.y).toBe(before.y);

    const expectedBefore = expectedPerspectivePixel(localCadToWorld(poseAssembled, LOCAL));
    const expectedAfter = expectedPerspectivePixel(localCadToWorld(poseMoved, LOCAL));
    expect(Math.hypot(before.x - expectedBefore.x, before.y - expectedBefore.y)).toBeLessThanOrEqual(2);
    expect(Math.hypot(after.x - expectedAfter.x, after.y - expectedAfter.y)).toBeLessThanOrEqual(2);

    expect(Math.hypot(after.x - before.x, after.y - before.y)).toBeGreaterThan(0.1);
    // The offset lifts the point in CAD +Y, so the screen y coordinate decreases.
    expect(after.y).toBeLessThan(before.y);
  });
});

describe('camera projection validation against the controller-constrained first frame', () => {
  const orthoTiny: CameraState = {
    position: [0, 0, 0.125],
    target: [0, 0, 0],
    up: [0, 1, 0],
    fov_deg: 4e-36,
    projection: 'orthographic',
    width: 1113,
    height: 857,
  };

  it('clamps the eye-to-target distance to the trackball bounds before accepting the projection', () => {
    // At the saved 0.125 m distance the orthographic frame is still finite in Float32.
    expect(cameraProjectionUsable(orthoTiny)).toBe(true);
    // The controller clamps a too-far eye down to its max distance; at that distance the tiny FOV's framing overflows.
    expect(cameraProjectionUsable(orthoTiny, { min: 0.001, max: 0.04 })).toBe(false);
  });

  it('clamps the camera position along the sightline so the first frame matches the validation', () => {
    const clamped = cameraFromState(orthoTiny, undefined, { min: 0.001, max: 0.04 });
    expect(clamped.position.distanceTo(new THREE.Vector3(0, 0, 0))).toBeCloseTo(0.04, 9);
  });

  it('rejects a camera whose projected anchor coordinates overflow the renderer precision', () => {
    const perspective: CameraState = { ...orthoTiny, projection: 'perspective', fov_deg: 1e-36, width: 800, height: 600 };
    // The projection centre is finite...
    expect(cameraProjectsWorldPoints(perspective, undefined, [[0, 0, 0]])).toBe(true);
    // ...but an off-axis anchor overflows Float32 screen coordinates and must be refused.
    expect(cameraProjectsWorldPoints(perspective, undefined, [[0.1, 0, 0]])).toBe(false);
    // An anchor that is merely off-screen (finite coordinates) stays allowed.
    expect(cameraProjectsWorldPoints({ ...perspective, fov_deg: 90 }, undefined, [[100, 0, 0]])).toBe(true);
  });

  it('rejects a non-finite clip point even when its visibility cannot be determined', () => {
    const camera: CameraState = { ...orthoTiny, fov_deg: 36, projection: 'perspective' };
    expect(cameraProjectsWorldPoints(camera, undefined, [[Number.NaN, 0, 0]])).toBe(false);
  });

  it('skips anchors at or behind the camera plane (hidden) instead of refusing the record', () => {
    const camera: CameraState = { position: [0, 0, 5], target: [0, 0, 0], up: [0, 1, 0], fov_deg: 36, projection: 'perspective', width: 800, height: 600 };
    // A point behind the eye (w <= 0) is not drawn; it must not make an otherwise valid camera look unusable.
    expect(cameraProjectsWorldPoints(camera, undefined, [[1, 0, 5]])).toBe(true);
    expect(cameraProjectsWorldPoints(camera, undefined, [[0, 0, 10]])).toBe(true);
    expect(cameraProjectsWorldPoints(camera, undefined, [[0, 0, 10], [0, 0, 0]])).toBe(true);
  });
});
