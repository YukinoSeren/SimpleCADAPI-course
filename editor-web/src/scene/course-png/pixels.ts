import type { Node } from 'three/webgpu';
import { RenderTarget, Vector2, type Object3D } from 'three';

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
  ) throw new Error('视口已变化，请重新导出');
}

const helpers = new Set(['scene-layer:section-handle', 'scene-layer:workplanes', 'scene-layer:connectors', 'entity-overlay']);

function drawBase(engine: BRepRenderer, target: RenderTarget): void {
  // Experiment only. Move this access behind a registered BRepRenderer method before integration.
  // Calling engine.render(target) or snapshotPng() would step controls and before-render hooks again.
  const pipeline = engine['pipeline'];
  const corner = engine['gizmoRect'].value;
  if (!pipeline) throw new Error('渲染器尚未就绪，请稍后重试');

  const { renderer, threeScene, camera } = engine;
  // PassNode caches one scene texture per animation frame. Without a per-render colour
  // pass, changing visibility after presentation still exports the previous handle pixels.
  const passes = new Set<Node>();
  const visited = new Set<Node>();
  function findScenePass(node: Node) {
    if (visited.has(node)) return;
    visited.add(node);
    if ('isPassNode' in node && node.isPassNode) {
      if ('scene' in node && node.scene === threeScene && node.updateBeforeType === 'frame') passes.add(node);
      return;
    }
    for (const child of node.getChildren()) findScenePass(child);
  }
  findScenePass(pipeline.outputNode);
  if (!passes.size) throw new Error('无法确认场景重绘，请重试。');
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
      if (helpers.has(object.name) || object.userData.pickRole === 'vertex') {
        hidden.push(object);
      }
    });
    for (const object of hidden) object.visible = false;
    corner.set(2, 2, 3, 3); // outside screen UV, with nonzero area
    for (const pass of passes) pass.updateBeforeType = 'render';
    renderer.setRenderTarget(target);
    pipeline.render();
    if (renderer.getRenderTarget() !== target) throw new Error('无法核对捕获来源，请重试');
  } finally {
    for (const pass of passes) pass.updateBeforeType = 'frame';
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

async function readPixels(engine: BRepRenderer, target: RenderTarget) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      engine.renderer.readRenderTargetPixelsAsync(target, 0, 0, target.width, target.height),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('读取视口超时，请重试。')), 10000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Call synchronously at the end of onFramePresented after the layer records have been checked.
 * Each capture owns its texture. Subsequent animation cannot overwrite its pixels during readback. */
export async function captureBase(
  engine: BRepRenderer, frame: PresentedFrame,
): Promise<{ source: PresentedFrame; canvas: HTMLCanvasElement }> {
  checkSource(engine, frame);
  const [width, height] = frame.viewport.drawingBuffer;
  const target = new RenderTarget(width, height, { depthBuffer: false });
  try {
    drawBase(engine, target);
    checkSource(engine, frame);
    if (target.width !== width || target.height !== height) throw new Error('捕获尺寸已变化，请重试');
    const pixels = await readPixels(engine, target);
    if (!(pixels instanceof Uint8Array)) throw new Error('无法读取视口像素，请重试');
    const rgba = snapshotPixels(pixels, width, height, frame.backend);
    // Shadows and grid lines can be translucent. A missing row cannot be a valid background.
    for (let y = 0; y < height; y++) {
      let x = 0;
      while (x < width && !rgba[(y * width + x) * 4 + 3]) x++;
      if (x === width) throw new Error('未读取到完整视口画面，请重试。');
    }
    // Like the editor's alpha:false display, show the final RGB without a second composite
    // against an arbitrary image viewer's background.
    for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('无法创建合成画布，请重试');
    context.putImageData(new ImageData(rgba, width, height), 0, 0);
    return { source: frame, canvas };
  } finally {
    target.dispose();
  }
}
