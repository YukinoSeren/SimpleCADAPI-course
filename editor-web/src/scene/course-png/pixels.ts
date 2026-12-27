import { t } from '../../i18n';
import type { Node, RenderPipeline } from 'three/webgpu';
import { RenderTarget, Vector2, type Object3D, type Vector4 } from 'three';

import type { PresentedFrame } from '../presented-frame';
import type { BRepRenderer } from '../renderer';
import { snapshotPixels } from '../renderer/snapshot-pixels';

function matches(actual: readonly number[], expected: readonly number[]): boolean {
  return actual.length === expected.length && actual.every((value, i) => Number.isFinite(value) && value === expected[i]);
}

/** Check the live draw inputs on both sides of submission, before starting any async work. */
function checkSource(engine: BRepRenderer, frame: PresentedFrame): void {
  const { camera, renderer, domElement } = engine;
  const rect = domElement.getBoundingClientRect();
  const { drawingBuffer: [width, height], widthCss, heightCss, originCss, pixelRatio } = frame.viewport;
  const buffer = renderer.getDrawingBufferSize(new Vector2());
  if (
    engine.presentedFrame !== frame || engine.backend !== frame.backend ||
    engine.viewportGeneration !== frame.viewportGeneration || engine.sceneGeneration !== frame.sceneGeneration ||
    engine.currentBindingId !== (frame.binding?.bindingId ?? null) || engine.poseRevision !== frame.poseRevision ||
    !matches(engine.modelRoot.matrixWorld.elements, frame.root) ||
    !matches(camera.matrixWorld.elements, frame.camera.matrixWorld) ||
    !matches(camera.matrixWorldInverse.elements, frame.camera.viewMatrix) ||
    !matches(camera.projectionMatrix.elements, frame.camera.projectionMatrix) ||
    !matches(camera.position.toArray(), frame.camera.position) || !matches(camera.up.toArray(), frame.camera.up) ||
    !matches(engine.controls.target.toArray(), frame.camera.target) ||
    !(widthCss > 0 && heightCss > 0 && width > 0 && height > 0) ||
    rect.left !== originCss[0] || rect.top !== originCss[1] || rect.width !== widthCss || rect.height !== heightCss ||
    renderer.getPixelRatio() !== pixelRatio || buffer.x !== width || buffer.y !== height ||
    domElement.width !== width || domElement.height !== height
  ) throw new Error(t('The viewport changed. Export again.'));
}

const helpers = new Set(['scene-layer:section-handle', 'scene-layer:workplanes', 'scene-layer:connectors', 'entity-overlay']);

type Output = {
  readonly pipeline: Pick<RenderPipeline, 'render'>;
  readonly corner: Vector4;
  readonly scenePass: Pick<Node, 'updateBeforeType'>;
};

function drawBase(engine: BRepRenderer, target: RenderTarget, output: Output): void {
  // Reuse this presentation's camera without running controls, pose callbacks or another animation step.
  const { scenePass, corner, pipeline } = output;
  const { renderer, threeScene, camera } = engine;
  // Three caches the colour pass per animation frame. Refresh it for this draw so hidden helpers disappear.
  const previousFrequency = scenePass.updateBeforeType;
  const previousTarget = renderer.getRenderTarget();
  const face = renderer.getActiveCubeFace();
  const level = renderer.getActiveMipmapLevel();
  const previousCorner = corner.clone();
  const hidden: Object3D[] = [];
  // RenderPipeline and its scene passes change these temporarily but may throw before restoring them.
  const mask = camera.layers.mask;
  const xr = renderer.xr.enabled;
  const mrt = renderer.getMRT();
  const sceneState = { name: threeScene.name, overrideMaterial: threeScene.overrideMaterial };
  const rendererState = {
    toneMapping: renderer.toneMapping, outputColorSpace: renderer.outputColorSpace,
    autoClear: renderer.autoClear, autoClearColor: renderer.autoClearColor,
    autoClearDepth: renderer.autoClearDepth, autoClearStencil: renderer.autoClearStencil,
    opaque: renderer.opaque, transparent: renderer.transparent,
    contextNode: renderer.contextNode, lighting: renderer.lighting,
  };
  try {
    // The exact contour shares OVERLAY_LAYER with the handle. Never disable that whole layer.
    threeScene.traverseVisible((object) => {
      // A model group can have any display name, including the name of a helper layer.
      const helper = object.userData.pickable === false && helpers.has(object.name);
      if (helper || object.userData.pickRole === 'vertex') {
        hidden.push(object);
      }
    });
    for (const object of hidden) object.visible = false;
    corner.set(2, 2, 3, 3); // outside screen UV, with nonzero area
    scenePass.updateBeforeType = 'render';
    renderer.setRenderTarget(target);
    try {
      pipeline.render();
    } catch (cause) {
      throw new Error(t('Could not render the image. Wait for the viewport to recover and retry.'), { cause });
    }
    if (renderer.getRenderTarget() !== target) throw new Error(t('Could not verify the render target. Please retry.'));
  } finally {
    scenePass.updateBeforeType = previousFrequency;
    for (const object of hidden) object.visible = true;
    corner.copy(previousCorner);
    camera.layers.mask = mask;
    renderer.xr.enabled = xr;
    Object.assign(threeScene, sceneState);
    Object.assign(renderer, rendererState);
    renderer.setMRT(mrt);
    renderer.setRenderTarget(previousTarget, face, level);
  }
}

async function readPixels(engine: BRepRenderer, target: RenderTarget, backend: PresentedFrame['backend']) {
  async function transfer() {
    try {
      const pixels = await engine.renderer.readRenderTargetPixelsAsync(target, 0, 0, target.width, target.height);
      if (!(pixels instanceof Uint8Array)) throw new TypeError('Expected RGBA8 pixels');
      return snapshotPixels(pixels, target.width, target.height, backend);
    } catch (cause) {
      throw new Error(t('Could not read viewport pixels. Please retry.'), { cause });
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      transfer(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(t('Viewport readback timed out. Please retry.'))), 10000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Call synchronously at the end of onFramePresented after the layer records have been checked.
 * Each capture owns its texture. Subsequent animation cannot overwrite its pixels during readback. */
export async function captureBase(
  engine: BRepRenderer, frame: PresentedFrame, output: Output | null,
): Promise<{ source: PresentedFrame; canvas: HTMLCanvasElement }> {
  if (!output) throw new Error(t('The renderer is not ready. Please retry.'));
  checkSource(engine, frame);
  const [width, height] = frame.viewport.drawingBuffer;
  const target = new RenderTarget(width, height, { depthBuffer: false });
  try {
    drawBase(engine, target, output);
    checkSource(engine, frame);
    if (target.width !== width || target.height !== height) throw new Error(t('Capture size changed. Please retry.'));
    const rgba = await readPixels(engine, target, frame.backend);
    // Shadows and grid lines can be translucent. A missing row cannot be a valid background.
    for (let y = 0; y < height; y++) {
      let x = 0;
      while (x < width && !rgba[(y * width + x) * 4 + 3]) x++;
      if (x === width) throw new Error(t('The viewport image was incomplete. Please retry.'));
    }
    // Like the editor's alpha:false display, show the final RGB without a second composite
    // against an arbitrary image viewer's background.
    for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error(t('Could not create a canvas. Please retry.'));
    context.putImageData(new ImageData(rgba, width, height), 0, 0);
    return { source: frame, canvas };
  } finally {
    target.dispose();
  }
}
