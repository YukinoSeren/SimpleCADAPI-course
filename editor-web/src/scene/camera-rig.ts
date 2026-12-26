// Direct camera control for sketch mode: the viewport's trackball is parked and the sketch overlay drives the camera
// (orbit, pan, dolly toward the cursor, an animated turn to look at a plane).  Units are the scene's: metres, CAD frame, Z up.

import * as THREE from 'three';
import type { BRepRenderer } from './renderer';
import type { GizmoHandle } from './renderer/brep-renderer';

export type Pose = { position: THREE.Vector3; target: THREE.Vector3; up: THREE.Vector3 };

/** A running animated move that can be cancelled and restarted after a failed import commit (P1 rollback). */
export type CameraAnimationSnapshot =
  | { readonly kind: 'pose'; readonly to: Pose; readonly remainingMs: number }
  | {
      readonly kind: 'turn';
      readonly target: THREE.Vector3;
      readonly direction: THREE.Vector3;
      readonly up: THREE.Vector3;
      readonly distance: number;
      readonly remainingMs: number;
    };

type RunningAnimation =
  | { readonly kind: 'pose'; readonly to: Pose; readonly started: number; readonly durationMs: number }
  | {
      readonly kind: 'turn';
      readonly target: THREE.Vector3;
      readonly direction: THREE.Vector3;
      readonly up: THREE.Vector3;
      readonly distance: number;
      readonly started: number;
      readonly durationMs: number;
    };

const clonePose = (pose: Pose): Pose => ({
  position: pose.position.clone(),
  target: pose.target.clone(),
  up: pose.up.clone(),
});

type Trackball = {
  _movePrev: THREE.Vector2; _moveCurr: THREE.Vector2; _lastAngle: number;
  _zoomStart: THREE.Vector2; _zoomEnd: THREE.Vector2;
  _panStart: THREE.Vector2; _panEnd: THREE.Vector2;
};

export class CameraRig {
  private animation = 0;
  private finishAnimation?: () => void;
  private runningAnimation: RunningAnimation | null = null;
  private saved: { min: number; max: number } | null = null;

  constructor(private readonly engine: BRepRenderer) {}

  private get camera() { return this.engine.camera; }
  private get controls() { return this.engine.controls; }

  /** Whether the sketch canvas has the camera (the trackball is parked). */
  get manual(): boolean {
    return this.saved !== null;
  }

  /** Park the trackball (sketch mode) or give the camera back to it; the sketch looks through an orthographic projection,
   * the viewport through the one the user chose. */
  setManual(on: boolean): void {
    this.cancelAnimation();
    this.engine.setOrthographic(on || this.engine.orthographicPreferred);
    if (on) {
      this.saved ??= { min: this.controls.minDistance, max: this.controls.maxDistance };
      this.controls.minDistance = 1e-5;
      this.controls.maxDistance = 1e5;
      this.controls.enabled = false;
    } else {
      if (this.saved) {
        this.controls.minDistance = this.saved.min;
        this.controls.maxDistance = this.saved.max;
        this.saved = null;
      }
      this.controls.enabled = true;
    }
    this.settle();
  }

  /** Kill the trackball's inertia, which would otherwise keep rolling a camera that was placed by hand. */
  private settle(): void {
    const t = this.controls as unknown as Trackball;
    t._movePrev.copy(t._moveCurr);
    t._lastAngle = 0;
    t._zoomStart.copy(t._zoomEnd);
    t._panStart.copy(t._panEnd);
  }

  get pose(): Pose {
    return { position: this.camera.position.clone(), target: this.controls.target.clone(), up: this.camera.up.clone() };
  }

  distance(): number {
    return this.camera.position.distanceTo(this.controls.target);
  }

  /** Apply a pose and, when provided, the vertical field of view in degrees. */
  set(pose: Pose, fovDeg?: number): void {
    if (fovDeg !== undefined && (!Number.isFinite(fovDeg) || fovDeg <= 0 || fovDeg >= 180)) {
      throw new RangeError('Camera field of view must be between 0 and 180 degrees');
    }
    if (fovDeg !== undefined) this.cancelAnimation();

    this.camera.position.copy(pose.position);
    this.camera.up.copy(pose.up).normalize();
    this.controls.target.copy(pose.target);
    this.camera.lookAt(pose.target);
    this.camera.updateMatrixWorld(true);
    if (fovDeg === undefined) {
      this.engine.syncProjection();
    } else {
      this.camera.fov = fovDeg;
      this.camera.updateProjectionMatrix();
    }
    this.settle();
    this.engine.invalidate();
  }

  cancelAnimation(): void {
    if (this.animation) cancelAnimationFrame(this.animation);
    this.animation = 0;
    this.runningAnimation = null;
    const finish = this.finishAnimation;
    this.finishAnimation = undefined;
    finish?.();
  }

  /** The animation still running now, for restoring it after a failed commit cancels it. */
  snapshotAnimation(): CameraAnimationSnapshot | null {
    const info = this.runningAnimation;
    if (info === null || !this.animation) return null;
    const remainingMs = info.durationMs - (performance.now() - info.started);
    if (!(remainingMs > 0)) return null;
    if (info.kind === 'pose') {
      return Object.freeze({ kind: 'pose', to: clonePose(info.to), remainingMs });
    }
    return Object.freeze({
      kind: 'turn',
      target: info.target.clone(),
      direction: info.direction.clone(),
      up: info.up.clone(),
      distance: info.distance,
      remainingMs,
    });
  }

  /** Restart a previously snapshotted animation from the current pose with its remaining duration. */
  resumeAnimation(snapshot: CameraAnimationSnapshot): void {
    if (snapshot.kind === 'pose') {
      void this.animateTo(clonePose(snapshot.to), Math.max(1, snapshot.remainingMs));
      return;
    }
    void this.turnTo(snapshot.direction.clone(), snapshot.up.clone(), Math.max(1, snapshot.remainingMs));
  }

  /** Move to a pose over `ms` (eased); resolves when it arrives or is replaced. */
  animateTo(to: Pose, ms = 450): Promise<void> {
    this.cancelAnimation();
    const from = this.pose;
    const start = performance.now();
    this.runningAnimation = { kind: 'pose', to: clonePose(to), started: start, durationMs: Math.max(ms, 1) };
    return new Promise((resolve) => {
      this.finishAnimation = resolve;
      const step = (now: number) => {
        const k = Math.min(1, (now - start) / Math.max(ms, 1));
        const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
        this.set({
          position: from.position.clone().lerp(to.position, e),
          target: from.target.clone().lerp(to.target, e),
          up: from.up.clone().lerp(to.up, e),
        });
        if (k < 1) this.animation = requestAnimationFrame(step);
        else {
          this.set(to);
          this.cancelAnimation();
        }
      };
      this.animation = requestAnimationFrame(step);
    });
  }

  /** Turn about the target to look from `direction` (unit, from the target to the eye) with `up` on top, keeping the
   * distance: the orientation is interpolated, so a half turn swings around instead of passing through the target. */
  turnTo(direction: THREE.Vector3, up: THREE.Vector3, ms = 380): Promise<void> {
    this.cancelAnimation();
    const target = this.controls.target.clone();
    const distance = this.distance();
    const orientation = (eye: THREE.Vector3, top: THREE.Vector3) =>
      new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().lookAt(eye, new THREE.Vector3(), top));
    const from = orientation(this.camera.position.clone().sub(target), this.camera.up);
    const to = orientation(direction, up);
    const start = performance.now();
    this.runningAnimation = {
      kind: 'turn',
      target: target.clone(),
      direction: direction.clone().normalize(),
      up: up.clone().normalize(),
      distance,
      started: start,
      durationMs: Math.max(ms, 1),
    };
    const pose = (q: THREE.Quaternion): Pose => ({
      position: target.clone().add(new THREE.Vector3(0, 0, 1).applyQuaternion(q).multiplyScalar(distance)),
      target: target.clone(),
      up: new THREE.Vector3(0, 1, 0).applyQuaternion(q),
    });
    return new Promise((resolve) => {
      this.finishAnimation = resolve;
      const step = (now: number) => {
        const k = Math.min(1, (now - start) / Math.max(ms, 1));
        const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
        this.set(pose(from.clone().slerp(to, e)));
        if (k < 1) this.animation = requestAnimationFrame(step);
        else this.cancelAnimation();
      };
      this.animation = requestAnimationFrame(step);
    });
  }

  /** Look from an end of an axis: from +Z or -Z with +Y on top, from the others with +Z on top. */
  lookFrom(handle: GizmoHandle): Promise<void> {
    const axis = { x: 0, y: 1, z: 2 }[handle[1] as 'x' | 'y' | 'z'];
    const direction = new THREE.Vector3().setComponent(axis, handle[0] === '+' ? 1 : -1);
    return this.turnTo(direction, axis === 2 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1));
  }

  /** Turn the view by 45° about the screen's vertical (`yaw`: the model turns right for +1) or horizontal axis (`pitch`:
   * the model tips towards the viewer for +1). */
  step(about: 'yaw' | 'pitch', sign: 1 | -1): Promise<void> {
    this.camera.updateMatrixWorld(true);
    const axis =
      about === 'yaw'
        ? new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 1)
        : new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0);
    const turn = new THREE.Quaternion().setFromAxisAngle(axis.normalize(), (-sign * Math.PI) / 4);
    const direction = this.camera.position.clone().sub(this.controls.target).normalize().applyQuaternion(turn);
    const up = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 1).applyQuaternion(turn);
    return this.turnTo(direction, up);
  }

  /** Free (trackball-like) rotation about the target; `dx`, `dy` in radians. */
  orbit(dx: number, dy: number): void {
    const camera = this.camera;
    camera.updateMatrixWorld(true);
    const target = this.controls.target;
    const eye = camera.position.clone().sub(target);
    const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0).normalize();
    const up = camera.up.clone().normalize();
    const q = new THREE.Quaternion()
      .setFromAxisAngle(up, -dx)
      .multiply(new THREE.Quaternion().setFromAxisAngle(right, -dy));
    eye.applyQuaternion(q);
    camera.up.copy(up.applyQuaternion(q)).normalize();
    this.set({ position: target.clone().add(eye), target: target.clone(), up: camera.up.clone() });
  }

  /** Slide the view by a pixel delta (the scene follows the cursor). */
  pan(dxPx: number, dyPx: number, height: number): void {
    const camera = this.camera;
    camera.updateMatrixWorld(true);
    const perPixel = (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * this.distance()) / Math.max(height, 1);
    const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0).normalize();
    const up = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1).normalize();
    const move = right.multiplyScalar(-dxPx * perPixel).add(up.multiplyScalar(dyPx * perPixel));
    this.set({ position: camera.position.clone().add(move), target: this.controls.target.clone().add(move), up: camera.up.clone() });
  }

  /** Dolly by `factor` (< 1 moves in) toward a world point (metres), so the point under the cursor stays under it. */
  dolly(factor: number, anchor?: THREE.Vector3 | null): void {
    const camera = this.camera;
    const target = this.controls.target;
    const distance = THREE.MathUtils.clamp(this.distance() * factor, 0.002, 500);
    const k = distance / Math.max(this.distance(), 1e-9);
    const about = anchor ?? target;
    const position = about.clone().add(camera.position.clone().sub(about).multiplyScalar(k));
    const nextTarget = about.clone().add(target.clone().sub(about).multiplyScalar(k));
    this.set({ position, target: nextTarget, up: camera.up.clone() });
  }
}
