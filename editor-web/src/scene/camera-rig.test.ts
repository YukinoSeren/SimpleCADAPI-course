import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { TrackballControls } from 'three/addons/controls/TrackballControls.js';

import { installProjectionSwitch, isOrthographic } from './camera-projection';
import { CameraRig } from './camera-rig';
import type { BRepRenderer } from './renderer';

function createRig(orthographic: boolean) {
  const camera = new THREE.PerspectiveCamera(42, 2, 0.01, 100);
  camera.position.set(0, 0, 5);
  camera.userData.orthographic = orthographic;
  const controls = new TrackballControls(camera);
  installProjectionSwitch(camera, () => camera.position.distanceTo(controls.target));
  camera.updateProjectionMatrix();

  const engine = {
    camera,
    controls,
    syncProjection: () => { if (isOrthographic(camera)) camera.updateProjectionMatrix(); },
    invalidate: () => {},
  } as BRepRenderer;
  return { rig: new CameraRig(engine), camera };
}

describe.each([
  { mode: 'perspective', orthographic: false, fartherY: 0.1 },
  { mode: 'orthographic', orthographic: true, fartherY: 0.2 },
])('restoring FOV in $mode', ({ orthographic, fartherY }) => {
  it('immediately changes framing when the saved FOV is the only field that changes', () => {
    const { rig, camera } = createRig(orthographic);
    const upAtTarget = new THREE.Vector3(0, 1, 0);

    rig.set(rig.pose, 90);

    // At 90 degrees and five metres from the target, the view extends five metres vertically from center.
    expect(upAtTarget.clone().project(camera).y).toBeCloseTo(0.2, 9);
    expect(new THREE.Vector3(0, 1, -5).project(camera).y).toBeCloseTo(fartherY, 9);
    expect(camera.fov).toBe(90);
    expect(upAtTarget.clone().project(camera).unproject(camera).distanceTo(upAtTarget)).toBeCloseTo(0, 9);
  });

  it('preserves the saved field of view when a later move only supplies the pose', () => {
    const { rig, camera } = createRig(orthographic);

    rig.set(rig.pose, 90);
    const pose = rig.pose;
    pose.position.z = 10;
    rig.set(pose);

    expect(new THREE.Vector3(0, 1, 0).project(camera).y).toBeCloseTo(0.1, 9);
    expect(camera.fov).toBe(90);
  });
});

it('bases orthographic framing on the restored eye-to-target distance', () => {
  const { rig, camera } = createRig(true);

  rig.set({
    position: new THREE.Vector3(1, 2, 14),
    target: new THREE.Vector3(1, 2, 4),
    up: new THREE.Vector3(0, 1, 0),
  }, 90);

  expect(new THREE.Vector3(1, 3, 4).project(camera).y).toBeCloseTo(0.1, 9);
});

it.each([NaN, Infinity, 0, 180])('rejects an invalid FOV (%s) before moving the camera', (fov) => {
  const { rig, camera } = createRig(true);
  const pose = rig.pose;
  pose.position.z = 10;

  expect(() => rig.set(pose, fov)).toThrow(RangeError);

  expect(rig.pose.position.z).toBe(5);
  expect(camera.fov).toBe(42);
});

it.each(['animateTo', 'turnTo'] as const)('restoring FOV settles %s without a later pose update', async (method) => {
  const { rig, camera } = createRig(true);
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal('cancelAnimationFrame', (frame: number) => { frames.delete(frame); });
  try {
    const restored = rig.pose;
    const running = method === 'animateTo'
      ? rig.animateTo({ ...restored, position: new THREE.Vector3(1, 2, 7) })
      : rig.turnTo(new THREE.Vector3(1, 0, 0), restored.up);
    let settled = false;
    void running.then(() => { settled = true; });

    rig.set(restored, 75);
    await Promise.resolve();

    expect(frames.size).toBe(0);
    expect(settled).toBe(true);
    expect(camera.position.toArray()).toEqual(restored.position.toArray());
    expect(camera.fov).toBe(75);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(['animateTo', 'turnTo'] as const)('snapshots and resumes a %s move after cancellation for rollback', (method) => {
  const { rig } = createRig(false);
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal('cancelAnimationFrame', (frame: number) => { frames.delete(frame); });
  try {
    const start = rig.pose;
    const running = method === 'animateTo'
      ? rig.animateTo({ ...start, position: new THREE.Vector3(1, 2, 7) }, 1000)
      : rig.turnTo(new THREE.Vector3(1, 0, 0), start.up, 1000);
    const snapshot = rig.snapshotAnimation();
    expect(snapshot?.kind).toBe(method === 'animateTo' ? 'pose' : 'turn');
    expect(snapshot?.remainingMs).toBeGreaterThan(0);

    rig.cancelAnimation();
    void running;
    expect(rig.snapshotAnimation()).toBeNull();
    expect(frames.size).toBe(0);

    rig.resumeAnimation(snapshot!);
    expect(frames.size).toBe(1);
    expect(rig.snapshotAnimation()?.kind).toBe(snapshot?.kind);
  } finally {
    rig.cancelAnimation();
    vi.unstubAllGlobals();
  }
});
