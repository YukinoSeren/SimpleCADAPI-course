import { t } from '../../i18n';
import { Color } from 'three';
import { modelKeyOf, type PreviewStateStore } from '../../lib/preview-state';
import type { SceneView } from '../scene-view';
import { checkFrame, type GateInput } from './gate';
import { composeAnnotations } from './compose';

export type PngHost = {
  readonly view: SceneView;
  readonly preview: PreviewStateStore;
  /** Read current tool state synchronously, including M-04 readCleanup(), never a captured React render. */
  tools(): Pick<GateInput, 'cleanup' | 'items' | 'dragging'>;
  current(): boolean;
};

function read(host: PngHost) {
  const { engine, sectionContours } = host.view;
  const canvas = engine.domElement;
  const rect = canvas.getBoundingClientRect();
  const frame = engine.presentedFrame;
  const input: GateInput = {
    ...host.tools(), frame, gate: host.preview.gate(),
    viewport: {
      originCss: [rect.left, rect.top], widthCss: rect.width, heightCss: rect.height,
      pixelRatio: engine.renderer.getPixelRatio(), drawingBuffer: [canvas.width, canvas.height],
    },
    clip: host.view.getSectionClip(), section: sectionContours?.state ?? null,
    presented: sectionContours?.presentedState ?? null, annotations: host.view.annotationSnapshot(),
  };
  checkFrame(input);
  if (!frame || !host.current() || engine.sceneGeneration !== frame.sceneGeneration ||
    engine.poseRevision !== frame.poseRevision || engine.currentBindingId !== frame.binding?.bindingId) {
    throw new Error(t('The model or exploded pose changed. Please retry.'));
  }
  const appearance = JSON.stringify([
    engine.renderer.getClearColor(new Color()).toArray(), engine.ssaoOn, engine.seamsShown,
    engine.edgesShown, [...engine.nodeVisibility],
  ]);
  return { ...input, frame, appearance };
}

type Checked = ReturnType<typeof read>;

/** E-05 caches one immutable pose table per revision. Camera and viewport are copied on every draw. */
function unchanged(a: Checked, b: Checked): boolean {
  const prev = a.frame, next = b.frame;
  return a.appearance === b.appearance && prev.viewportGeneration === next.viewportGeneration && prev.frameId < next.frameId &&
    prev.sceneGeneration === next.sceneGeneration && prev.poseRevision === next.poseRevision &&
    prev.backend === next.backend && prev.poses === next.poses &&
    prev.root.every((n, i) => n === next.root[i]) &&
    JSON.stringify(prev.camera) === JSON.stringify(next.camera) &&
    JSON.stringify(prev.explode) === JSON.stringify(next.explode) &&
    JSON.stringify(prev.viewport) === JSON.stringify(next.viewport) &&
    a.cleanup.session === b.cleanup.session && a.cleanup.status === b.cleanup.status &&
    a.clip?.revision === b.clip?.revision && a.section?.state_version === b.section?.state_version &&
    a.items === b.items &&
    JSON.stringify(a.annotations.visible) === JSON.stringify(b.annotations.visible) &&
    JSON.stringify(a.annotations.hidden) === JSON.stringify(b.annotations.hidden);
}

function captureNext(host: PngHost, click: Checked, valid: () => boolean) {
  const engine = host.view.engine;
  type Captured = { frozen: Checked; canvas: HTMLCanvasElement };
  return new Promise<Captured>((resolve, reject) => {
    // LOD replacement can change occlusion without advancing sceneGeneration or poseRevision.
    let geometryChanged = false;
    const offGeometry = engine.onGeometryChanged(() => { geometryChanged = true; });
    const timeout = setTimeout(() => {
      offGeometry();
      stop();
      reject(new Error(t('Capture timed out. Please retry.')));
    }, 10000);
    const stop = engine.onFramePresented(frame => {
      stop();
      offGeometry();
      clearTimeout(timeout);
      try {
        const frozen = read(host);
        if (geometryChanged || frozen.frame !== frame || !valid() || !unchanged(click, frozen)) {
          throw new Error(t('The view or annotations changed. Retry once the view is stable.'));
        }
        // No await between checking the frame and submitting the offscreen draw.
        engine.captureCourseBase(frame).then(({ source, canvas }) => {
          if (source !== frame) throw new Error(t('The image came from another frame. Please retry.'));
          resolve({ frozen, canvas });
        }).catch(reject);
      } catch (error) {
        reject(error);
      }
    });
    try {
      engine.requestFrame();
    } catch (error) {
      clearTimeout(timeout);
      offGeometry();
      stop();
      reject(error);
    }
  });
}

function encode(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error(t('Could not encode the PNG. Please retry.')));
    const timeout = setTimeout(fail, 15000);
    try {
      canvas.toBlob(blob => {
        clearTimeout(timeout);
        if (blob?.type === 'image/png' && blob.size > 0) resolve(blob);
        else fail();
      }, 'image/png');
    } catch {
      clearTimeout(timeout);
      fail();
    }
  });
}

function download(blob: Blob) {
  const link = document.createElement('a');
  link.download = 'inspection.png';
  link.href = URL.createObjectURL(blob);
  try {
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  }
}

const busy = new WeakSet<SceneView>();

/** One manual attempt. The caller displays any rejection; no retries or tool mutations. */
export async function exportCoursePng(host: PngHost) {
  const { view, preview } = host;
  if (busy.has(view)) throw new Error(t('A PNG export is already in progress.'));
  const click = read(host);
  if (!click.gate.allowed) throw new Error(t('The model is not ready. Please retry.'));
  const invalidation = preview.invalidation;
  const key = modelKeyOf(click.gate.state);
  const { bindingId: binding, notebookKey, workspaceId } = click.gate.state;
  let revoked = false;
  const valid = () => {
    const gate = preview.gate();
    return !revoked && invalidation === preview.invalidation && host.current() && gate.allowed && modelKeyOf(gate.state) === key &&
      gate.state.workspaceId === workspaceId && gate.state.notebookKey === notebookKey &&
      gate.state.bindingId === binding && view.engine.currentBindingId === binding &&
      view.engine.sceneGeneration === click.frame.sceneGeneration &&
      view.engine.presentedFrame?.viewportGeneration === click.frame.viewportGeneration;
  };
  // Latch transient invalidation, even if the same model reconnects before encoding completes.
  const off = preview.subscribe(() => { if (!valid()) revoked = true; });
  busy.add(view);
  try {
    const { frozen, canvas } = await captureNext(host, click, valid);
    composeAnnotations(canvas, frozen.frame.viewport, frozen.annotations);
    const blob = await encode(canvas);
    if (!valid()) throw new Error(t('The model or connection changed. No image was downloaded. Please retry.'));
    download(blob);
    return frozen;
  } finally {
    off();
    busy.delete(view);
  }
}
