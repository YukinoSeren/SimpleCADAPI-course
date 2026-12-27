import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { TrackballControls } from 'three/addons/controls/TrackballControls.js';

import { PROJECTION_CHANGED_EVENT, installProjectionSwitch, isOrthographic } from './camera-projection';
import { CameraRig } from './camera-rig';
import { BRepRenderer, type CameraState } from './renderer';
import { SceneView } from './scene-view';

type CameraProjection = 'perspective' | 'orthographic';
type SavedCamera = CameraState & { projection?: CameraProjection };

const WIDTH = 800;
const HEIGHT = 600;
const BASELINE = new THREE.Vector3(0.3, 0.2, 0);

/** The camera and controls a SceneView/BRepRenderer pair share, without a GPU renderer. */
function harness(orthographic: boolean) {
  const camera = new THREE.PerspectiveCamera(42, WIDTH / HEIGHT, 0.01, 100);
  camera.position.set(0, 0, 5);
  camera.up.set(0, 1, 0);
  camera.userData.orthographic = orthographic;
  const controls = new TrackballControls(camera);
  controls.target.set(0, 0, 0);
  installProjectionSwitch(camera, () => camera.position.distanceTo(controls.target));
  camera.updateProjectionMatrix();

  const engine = {
    camera,
    controls,
    preferProjection: (on: boolean) => {
      if (isOrthographic(camera) === on) return;
      camera.userData.orthographic = on;
      camera.updateProjectionMatrix();
    },
    syncProjection: () => {
      if (isOrthographic(camera)) camera.updateProjectionMatrix();
    },
    invalidate: () => {},
  } as unknown as BRepRenderer;

  // getCameraState reads only the camera, the controls and the canvas size.
  const renderer = Object.create(BRepRenderer.prototype) as BRepRenderer;
  Object.assign(renderer, {
    camera,
    controls,
    renderer: { domElement: { getBoundingClientRect: () => ({ width: WIDTH, height: HEIGHT }) } },
  });

  // setCameraState reads only the engine and the rig.
  const view = Object.create(SceneView.prototype) as SceneView;
  Object.assign(view, { engine, rig: new CameraRig(engine) });

  return { camera, controls, renderer, view };
}

const saved = (orthographic: boolean): SavedCamera => ({
  position: [0, 0, 5],
  target: [0, 0, 0],
  up: [0, 1, 0],
  fov_deg: 42,
  width: WIDTH,
  height: HEIGHT,
  projection: orthographic ? 'orthographic' : 'perspective',
});

function cssPoint(camera: THREE.Camera): THREE.Vector2 {
  const ndc = BASELINE.clone().project(camera);
  return new THREE.Vector2(((ndc.x + 1) / 2) * WIDTH, ((1 - ndc.y) / 2) * HEIGHT);
}

describe('camera state save and restore', () => {
  it.each([false, true])('reports the projection the camera is using (orthographic: %s)', (orthographic) => {
    const { renderer } = harness(orthographic);
    const state = renderer.getCameraState() as SavedCamera;
    expect(state.projection).toBe(orthographic ? 'orthographic' : 'perspective');
  });

  it('applies a saved orthographic projection to a perspective viewport', () => {
    const { view, camera } = harness(false);
    view.setCameraState(saved(true));
    expect(isOrthographic(camera)).toBe(true);
  });

  it('applies a saved perspective projection to an orthographic viewport', () => {
    const { view, camera } = harness(true);
    view.setCameraState(saved(false));
    expect(isOrthographic(camera)).toBe(false);
  });

  it.each([false, true])(
    'round-trips position, target, up, FOV and projection (%s)',
    (orthographic) => {
      const { camera, controls, renderer, view } = harness(orthographic);
      const before = renderer.getCameraState() as SavedCamera;
      const beforePixels = cssPoint(camera);

      camera.position.set(1, 2, 3);
      controls.target.set(1, 2, -1);
      camera.lookAt(controls.target);
      camera.fov = 67;
      camera.userData.orthographic = !orthographic;
      camera.updateProjectionMatrix();

      view.setCameraState(before);

      const after = renderer.getCameraState() as SavedCamera;
      expect(after.position).toEqual(before.position);
      expect(after.target).toEqual(before.target);
      expect(after.up).toEqual(before.up);
      expect(after.fov_deg).toBe(before.fov_deg);
      expect(after.projection).toBe(before.projection);
      expect(cssPoint(camera).distanceTo(beforePixels)).toBeLessThanOrEqual(2);
    },
  );

  it.each([false, true])(
    'keeps a baseline point within 2 CSS px after an FOV-only round-trip (%s)',
    (orthographic) => {
      const { camera, renderer, view } = harness(orthographic);
      const before = renderer.getCameraState() as SavedCamera;
      const beforePixels = cssPoint(camera);

      view.setCameraState({ ...before, fov_deg: 67 });
      expect(camera.fov).toBe(67);

      view.setCameraState(before);

      expect(camera.fov).toBe(before.fov_deg);
      expect(cssPoint(camera).distanceTo(beforePixels)).toBeLessThanOrEqual(2);
    },
  );

  it('announces a restored projection so the viewport indicator follows an imported record', () => {
    const target = new EventTarget();
    vi.stubGlobal('window', target);
    try {
      const { camera, view } = harness(false);
      const changed = vi.fn();
      target.addEventListener(PROJECTION_CHANGED_EVENT, changed);
      view.setCameraState(saved(true));
      expect(changed).toHaveBeenCalledOnce();
      expect(isOrthographic(camera)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('restores a record without projection as perspective, even from an orthographic viewport', () => {
    const { camera, view } = harness(true);
    const legacy: CameraState = {
      position: [0, 0, 5],
      target: [0, 0, 0],
      up: [0, 1, 0],
      fov_deg: 42,
      width: WIDTH,
      height: HEIGHT,
    };

    view.setCameraState(legacy);

    expect(isOrthographic(camera)).toBe(false);
    expect(camera.fov).toBe(42);
  });
});
