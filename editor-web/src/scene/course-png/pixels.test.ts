import i18n from '../../i18n';
import { Group, PerspectiveCamera, RenderTarget, Scene, Vector3, Vector4 } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PresentedFrame } from '../presented-frame';
import type { BRepRenderer } from '../renderer';
import { captureBase } from './pixels';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// A tiny RGBA8 target with unequal rows makes GL inversion and WebGPU stride failures visible.
const top = [220, 20, 15, 255, 3, 1, 0, 255];
const bottom = [4, 0, 0, 255, 13, 7, 50, 255];

function setup(backend: PresentedFrame['backend'] = 'WebGL2') {
  const putImageData = vi.fn();
  const canvas = { width: 0, height: 0, getContext: () => ({ putImageData }) };
  vi.stubGlobal('document', { createElement: () => canvas });
  vi.stubGlobal('ImageData', class { constructor(public data: Uint8ClampedArray) {} });
  const camera = new PerspectiveCamera();
  const controls = { target: new Vector3(), update: vi.fn() };
  const threeScene = new Scene();
  const modelRoot = new Group();
  const handles = new Group();
  handles.name = 'scene-layer:section-handle';
  const contour = new Group();
  contour.name = 'scene-layer:section-contour';
  const selection = new Group();
  selection.name = 'entity-overlay';
  const vertices = new Group();
  vertices.userData.pickRole = 'vertex';
  modelRoot.add(selection, vertices);
  const helpers = ['workplanes', 'connectors'].map(name => {
    const object = new Group();
    object.name = 'scene-layer:' + name;
    return object;
  });
  const helperNames = [handles, selection, ...helpers].map(object => {
    object.userData.pickable = false;
    return object.name;
  });
  // User-provided display names may be identical to editor layer names.
  const parts = helperNames.map(name => {
    const group = new Group();
    group.name = name;
    return group;
  });
  modelRoot.add(...parts);
  threeScene.add(handles, contour, modelRoot, ...helpers);
  const corner = new Vector4(.7, .1, .9, .3);
  const rect = { left: 120, top: 80, width: 1, height: 1 };
  const frame: PresentedFrame = {
    backend, viewportGeneration: 7, sceneGeneration: 3, poseRevision: 6, frameId: 55,
    binding: { bindingId: 'current', bindingStatus: 'ready', session: {
      serverInstanceId: 'test', workspaceId: 'work', notebookKey: 'pair.py',
      activationEpoch: 1, kernelEpoch: 1, modelPublishId: 2,
    } },
    poses: new Map(), explode: null,
    viewport: { originCss: [120, 80], widthCss: 1, heightCss: 1, pixelRatio: 2, drawingBuffer: [2, 2] },
    camera: {
      projection: 'perspective', fovDeg: camera.fov, near: camera.near, far: camera.far,
      clipDepth: backend === 'WebGL2' ? 'minus-one-to-one' : 'zero-to-one',
      position: camera.position.toArray(), target: controls.target.toArray(), up: camera.up.toArray(),
      matrixWorld: camera.matrixWorld.toArray(), viewMatrix: camera.matrixWorldInverse.toArray(),
      projectionMatrix: camera.projectionMatrix.toArray(),
    },
    root: modelRoot.matrixWorld.toArray(),
  };
  const previous = new RenderTarget();
  let current = previous;
  const bytes = backend === 'WebGL2'
    ? new Uint8Array([...bottom, ...top])
    : new Uint8Array([...top, ...Array(248).fill(0), ...bottom]);
  const renderer = {
    xr: { enabled: true }, toneMapping: 1, outputColorSpace: 'srgb', getPixelRatio: () => 2,
    getDrawingBufferSize: () => ({ x: 2, y: 2 }),
    getRenderTarget: () => current,
    setRenderTarget: vi.fn((target: RenderTarget) => { current = target; }),
    getActiveCubeFace: () => 0, getActiveMipmapLevel: () => 0,
    getMRT: () => null, setMRT: vi.fn(),
    readRenderTargetPixelsAsync: vi.fn(async () => bytes),
  };
  const scenePass = { updateBeforeType: 'frame' as const };
  const pipeline = {
    render: vi.fn(() => {
      expect(scenePass.updateBeforeType).toBe('render');
      expect(current).not.toBe(previous);
      expect(handles.visible || selection.visible || vertices.visible).toBe(false);
      expect(contour.visible).toBe(true);
      expect(parts.every(part => part.visible)).toBe(true);
      expect(helpers.some(object => object.visible)).toBe(false);
      expect(corner.x).toBeGreaterThan(1);
    }),
  };
  const engine = {
    backend, viewportGeneration: 7, sceneGeneration: 3, poseRevision: 6, currentBindingId: 'current',
    camera, controls, modelRoot, threeScene, renderer,
    presentedFrame: frame,
    domElement: { getBoundingClientRect: () => rect, width: 2, height: 2 },
  };
  const capture = () => captureBase(engine as unknown as BRepRenderer, frame, { pipeline, scenePass, corner });
  const restored = () => {
    expect(scenePass.updateBeforeType).toBe('frame');
    expect(current).toBe(previous);
    expect(corner.toArray()).toEqual([.7, .1, .9, .3]);
    expect(selection.visible && vertices.visible && contour.visible).toBe(true);
    expect(helpers.every(object => object.visible)).toBe(true);
    expect(controls.update).not.toHaveBeenCalled();
    expect(renderer.toneMapping).toBe(1);
    expect(renderer.xr.enabled).toBe(true);
    expect(camera.layers.mask).toBe(1);
  };
  return { engine, frame, capture, restored, renderer, pipeline, rect, handles, bytes, canvas, putImageData };
}

void i18n.changeLanguage('zh-CN');

describe('course PNG offscreen submission', () => {
  it.each(['WebGPU', 'WebGL2'] as const)('owns one %s texture and restores the viewport before awaiting', async (backend) => {
    const rig = setup(backend);
    const dispose = vi.spyOn(RenderTarget.prototype, 'dispose');
    const pending = rig.capture();
    rig.restored();
    expect(rig.handles.visible).toBe(true);
    expect(rig.renderer.readRenderTargetPixelsAsync).toHaveBeenCalledOnce();
    expect(dispose).not.toHaveBeenCalled();
    rig.engine.presentedFrame = { ...rig.frame, frameId: 56 };
    const result = await pending;
    expect(result.source).toBe(rig.frame);
    expect(result.canvas).toMatchObject({ width: 2, height: 2 });
    expect(Array.from(rig.putImageData.mock.calls[0][0].data)).toEqual([...top, ...bottom]);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it.each(['frame', 'pose', 'camera', 'binding', 'origin', 'size'] as const)('rejects a changed %s before drawing', async (field) => {
    const { engine, capture, rect, pipeline, renderer } = setup();
    switch (field) {
      case 'frame': engine.presentedFrame = { ...engine.presentedFrame, frameId: 56 }; break;
      case 'pose': engine.poseRevision++; break;
      case 'camera': engine.camera.projectionMatrix.elements[0] += .01; break;
      case 'binding': engine.currentBindingId = 'next'; break;
      case 'origin': rect.left++; break;
      case 'size': engine.domElement.width++; break;
    }
    await expect(capture()).rejects.toThrow('视口已变化');
    expect(pipeline.render).not.toHaveBeenCalled();
    expect(renderer.readRenderTargetPixelsAsync).not.toHaveBeenCalled();
  });

  it('discards a renderer without a live pipeline before requesting a readback', async () => {
    const rig = setup();
    await expect(captureBase(rig.engine as unknown as BRepRenderer, rig.frame, null)).rejects.toThrow(/尚未就绪/);
    expect(rig.renderer.readRenderTargetPixelsAsync).not.toHaveBeenCalled();
  });

  it('rejects a frame replacement during submission and never reads the target', async () => {
    const rig = setup();
    rig.pipeline.render.mockImplementationOnce(() => {
      rig.engine.presentedFrame = { ...rig.frame, frameId: 56 };
    });
    await expect(rig.capture()).rejects.toThrow('视口已变化');
    rig.restored();
    expect(rig.renderer.readRenderTargetPixelsAsync).not.toHaveBeenCalled();
  });

  it('restores a hidden handle, render state and target after a failing pass', async () => {
    const rig = setup();
    const dispose = vi.spyOn(RenderTarget.prototype, 'dispose');
    rig.handles.visible = false;
    rig.pipeline.render.mockImplementationOnce(() => {
      rig.engine.camera.layers.mask = 0;
      rig.renderer.toneMapping = 0;
      rig.renderer.xr.enabled = false;
      throw new Error('failed pass');
    });
    await expect(rig.capture()).rejects.toMatchObject({ message: expect.stringMatching(/无法渲染/), cause: expect.any(Error) });
    rig.restored();
    expect(rig.handles.visible).toBe(false);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('reports GPU transfer failures in the active language and permits a fresh manual attempt', async () => {
    const rig = setup('WebGPU');
    const cause = new TypeError('device texture unavailable');
    rig.renderer.readRenderTargetPixelsAsync.mockRejectedValueOnce(cause);
    await expect(rig.capture()).rejects.toMatchObject({ message: expect.stringMatching(/无法读取视口像素/), cause });
    rig.restored();
    await i18n.changeLanguage('en');
    try {
      await expect(captureBase(rig.engine as unknown as BRepRenderer, rig.frame, null)).rejects.toThrow(/renderer is not ready/);
      await expect(rig.capture()).resolves.toMatchObject({ source: rig.frame });
    } finally {
      await i18n.changeLanguage('zh-CN');
    }
  });

  it('releases the private texture when a GPU transfer never settles', async () => {
    vi.useFakeTimers();
    const rig = setup();
    const dispose = vi.spyOn(RenderTarget.prototype, 'dispose');
    rig.renderer.readRenderTargetPixelsAsync.mockReturnValueOnce(new Promise(() => {}));
    const rejected = expect(rig.capture()).rejects.toThrow('超时');
    await vi.advanceTimersByTimeAsync(10000);
    await rejected;
    rig.restored();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it.each(['error', 'short', 'transparent', 'missing-row', 'no-context'])('discards invalid readback (%s)', async (reason) => {
    const rig = setup();
    const dispose = vi.spyOn(RenderTarget.prototype, 'dispose');
    const read = rig.renderer.readRenderTargetPixelsAsync;
    if (reason === 'error') read.mockRejectedValueOnce(new Error('device lost'));
    if (reason === 'short') read.mockResolvedValueOnce(rig.bytes.slice(0, 8));
    if (reason === 'missing-row') rig.bytes.fill(0, 0, 8);
    if (reason === 'transparent') rig.bytes.fill(0);
    if (reason === 'no-context') Object.assign(rig.canvas, { getContext: () => null });
    await expect(rig.capture()).rejects.toThrow();
    rig.restored();
    expect(rig.putImageData).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
  });
});
