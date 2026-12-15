// The base presented frame (E-05): a read-only record of what one on-screen render drew, published after the render
// was submitted.  Annotations (IA-02/04) and the course image (IA-06) read it; nothing here captures pixels.
//
// Identity (docs/冲突评审/03-方案与验收.md, "基础呈现帧" and "帧提交与像素核对"):
// - `viewportGeneration`: one per renderer, i.e. per canvas; a viewport rebuilt or remounted gets a new one.
// - `frameId`: allocated when a render is prepared, increasing within one viewport generation.  Only renders to the
//   screen count: an idle tick that draws nothing and an offscreen render (snapshotPng) allocate none.
// - `binding`: the session and binding of the model the viewport shows, as the page held them when the frame was
//   prepared; null when the page cannot vouch for the model on screen (no publish state, or the viewport shows another
//   model than the state describes).
// - `sceneGeneration`, `poseRevision`: the scene contents and the display poses drawn.
//
// Coordinates: matrices are column-major numbers (`Matrix4.fromArray`), poses in modelRoot-local glTF metres as in
// lib/inspection-contracts.ts, the root and the camera in Three world metres; the viewport rectangle is the canvas in
// CSS px of the page's client area (getBoundingClientRect).

import * as THREE from 'three';

import type { BindingStatus } from '../lib/preview-state';
import type { CameraProjection } from './renderer/brep-renderer';
import type { FrozenNodePose, FrozenPoseTable } from './renderer/display-matrices';
import { CAD_TO_GLTF } from './cad-three';
import type { Vec3Mm } from './explode-pose';

export type { FrozenNodePose, FrozenPoseTable };

/** The publish session of the model on screen (lib/preview-state.ts). */
export type FrameSession = {
  readonly serverInstanceId: string;
  readonly workspaceId: string;
  readonly notebookKey: string | null;
  readonly activationEpoch: number;
  readonly kernelEpoch: number;
  readonly modelPublishId: number;
};

/** The explode step applied to this frame's poses (null: no plan bound). */
export type FrameExplode = {
  readonly planRevision: string;
  /** The step the parts are at or moving to. */
  readonly step: number;
  readonly stepCount: number;
  /** True when the poses are exactly the step's own (no transition in progress). */
  readonly settled: boolean;
};

/** What the page knows of the frame's model when the frame is prepared (supplied by the page, see setFrameContext). */
export type FrameContext = {
  readonly binding: {
    readonly session: FrameSession;
    readonly bindingId: string | null;
    readonly bindingStatus: BindingStatus;
  } | null;
  readonly explode: FrameExplode | null;
};

export type FrameCamera = {
  readonly projection: CameraProjection;
  readonly position: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly up: readonly [number, number, number];
  readonly fovDeg: number;
  readonly near: number;
  readonly far: number;
  /** camera.matrixWorld. */
  readonly matrixWorld: readonly number[];
  /** camera.matrixWorldInverse: Three world -> view. */
  readonly viewMatrix: readonly number[];
  /** camera.projectionMatrix: view -> clip (orthographic when `projection` says so). */
  readonly projectionMatrix: readonly number[];
  /** The clip-space depth range of `projectionMatrix`: WebGPU's 0..1, WebGL's -1..1. */
  readonly clipDepth: 'zero-to-one' | 'minus-one-to-one';
};

export type FrameViewport = {
  /** The canvas's top-left corner in the page's client area, CSS px. */
  readonly originCss: readonly [number, number];
  readonly widthCss: number;
  readonly heightCss: number;
  readonly pixelRatio: number;
  /** The drawing buffer the frame was drawn into, device px. */
  readonly drawingBuffer: readonly [number, number];
};

export type PresentedFrame = {
  readonly viewportGeneration: number;
  readonly frameId: number;
  readonly backend: 'WebGPU' | 'WebGL2';
  readonly binding: FrameContext['binding'];
  readonly sceneGeneration: number;
  readonly poseRevision: number;
  /** modelRoot.matrixWorld (R). */
  readonly root: readonly number[];
  /** Every node on screen: assembled and display matrices at `poseRevision`. */
  readonly poses: FrozenPoseTable;
  readonly explode: FrameExplode | null;
  readonly camera: FrameCamera;
  readonly viewport: FrameViewport;
};

/** The identity a consumer compares to decide that two records describe the same presented frame. */
export type FrameIdentity = Pick<PresentedFrame, 'viewportGeneration' | 'frameId' | 'sceneGeneration' | 'poseRevision'> & {
  readonly bindingId: string | null;
  readonly serverInstanceId: string | null;
};

export function frameIdentity(frame: PresentedFrame): FrameIdentity {
  return {
    viewportGeneration: frame.viewportGeneration,
    frameId: frame.frameId,
    sceneGeneration: frame.sceneGeneration,
    poseRevision: frame.poseRevision,
    bindingId: frame.binding?.bindingId ?? null,
    serverInstanceId: frame.binding?.session.serverInstanceId ?? null,
  };
}

export const sameFrame = (a: FrameIdentity, b: FrameIdentity): boolean =>
  a.viewportGeneration === b.viewportGeneration && a.frameId === b.frameId && a.sceneGeneration === b.sceneGeneration &&
  a.poseRevision === b.poseRevision && a.bindingId === b.bindingId && a.serverInstanceId === b.serverInstanceId;

// -- reading a frame -------------------------------------------------------------------------------------

const matrix = (elements: readonly number[]) => new THREE.Matrix4().fromArray(elements as number[]);

/** H = R D F of a node in this frame: part-local CAD mm -> Three world metres.  null for a node not on screen. */
export function frameLocalCadToWorld(frame: PresentedFrame, nodeId: string): THREE.Matrix4 | null {
  const pose = frame.poses.get(nodeId);
  if (!pose) return null;
  return matrix(frame.root).multiply(matrix(pose.display)).multiply(CAD_TO_GLTF);
}

/** A Three world point where this frame drew it, in the page's client CSS px; null behind the camera or outside the
 * depth range (it was not drawn). */
export function frameWorldToClientCss(frame: PresentedFrame, worldPoint: THREE.Vector3): [number, number] | null {
  const clip = new THREE.Vector4(worldPoint.x, worldPoint.y, worldPoint.z, 1)
    .applyMatrix4(matrix(frame.camera.viewMatrix))
    .applyMatrix4(matrix(frame.camera.projectionMatrix));
  if (!(clip.w > 0)) return null;
  const x = clip.x / clip.w;
  const y = clip.y / clip.w;
  const z = clip.z / clip.w;
  const nearest = frame.camera.clipDepth === 'zero-to-one' ? 0 : -1;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !(z >= nearest && z <= 1)) return null;
  const { originCss, widthCss, heightCss } = frame.viewport;
  return [originCss[0] + (x + 1) / 2 * widthCss, originCss[1] + (1 - y) / 2 * heightCss];
}

/** A part-local CAD point (mm) of a node where this frame drew it, client CSS px (null: not drawn, or no such node). */
export function frameLocalCadToClientCss(frame: PresentedFrame, nodeId: string, pointMm: Vec3Mm): [number, number] | null {
  const h = frameLocalCadToWorld(frame, nodeId);
  if (!h) return null;
  return frameWorldToClientCss(frame, new THREE.Vector3(pointMm[0], pointMm[1], pointMm[2]).applyMatrix4(h));
}
