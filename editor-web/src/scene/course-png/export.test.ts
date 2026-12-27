import i18n from '../../i18n';
import { Color, Group, Matrix4, Scene } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';

import fixture from '../../../../test/fixtures/preview_state/pair.json';
import { PreviewStateStore } from '../../lib/preview-state';
import { EMPTY_ANNOTATION_SNAPSHOT, type AnnotationItem, type AnnotationSnapshot } from '../annotation-layer';
import { frameIdentity, type PresentedFrame } from '../presented-frame';
import type { SceneView } from '../scene-view';
import { composeAnnotations } from './compose';
import { exportCoursePng, type PngHost } from './export';


// Drive the real admission gate and preview subscriptions. Keep the GPU and browser
// boundaries controllable so each test can deliver a callback at a precise instant.
const captureBase = vi.fn<SceneView['engine']['captureCourseBase']>();
vi.mock('./compose', () => ({ composeAnnotations: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

const png = new Blob(['encoded'], { type: 'image/png' });

function setup() {
  vi.useFakeTimers();
  const preview = new PreviewStateStore();
  const wire = fixture.bound;
  preview.setConnected(true);
  preview.acceptInstance(wire.server_instance_id);
  preview.receive(wire);
  preview.viewportApplied(preview.state);
  const state = preview.state!;
  const matrix = new Matrix4().elements;
  const first: PresentedFrame = {
    frameId: 10, viewportGeneration: 7, sceneGeneration: 4, poseRevision: 6, backend: 'WebGPU',
    binding: { bindingId: state.bindingId, bindingStatus: 'ready', session: state },
    viewport: { originCss: [120, 80], widthCss: 800, heightCss: 600, drawingBuffer: [1600, 1200], pixelRatio: 2 },
    root: matrix, poses: new Map([['lid', { display: matrix, assembled: matrix }]]),
    explode: { planRevision: wire.plan_revision, step: 0, stepCount: 1, settled: true },
    camera: {
      position: [0, 0, 1], target: [0, 0, 0], up: [0, 1, 0], projection: 'perspective',
      fovDeg: 42, near: 0.01, far: 100, matrixWorld: matrix, viewMatrix: matrix,
      projectionMatrix: matrix, clipDepth: 'zero-to-one',
    },
  };
  const frames = new Set<(frame: PresentedFrame) => void>();
  const geometry = new Set<() => void>();
  const rect = { left: 120, top: 80, width: 800, height: 600 };
  const modelRoot = new Group();
  const lid = new Group();
  modelRoot.add(lid);
  const threeScene = new Scene();
  threeScene.add(modelRoot);
  const clear = new Color('white');
  const engine = {
    captureCourseBase: captureBase, modelRoot, threeScene, ssaoOn: true, seamsShown: false, edgesShown: true,
    nodeVisibility: new Map<string, boolean>(), nodes: [{ node_id: 'lid' }], nodeObject: () => lid,
    domElement: { width: 1600, height: 1200, getBoundingClientRect: () => rect },
    renderer: { getPixelRatio: () => 2, getClearColor: (out: Color) => out.copy(clear) },
    presentedFrame: first, sceneGeneration: 4, poseRevision: 6, currentBindingId: state.bindingId,
    onFramePresented: (fn: (frame: PresentedFrame) => void) => { frames.add(fn); return () => frames.delete(fn); },
    onGeometryChanged: (fn: () => void) => { geometry.add(fn); return () => geometry.delete(fn); },
    requestFrame: vi.fn(),
  };
  const closed = { phase: 'closed', active: false, state_version: 1, contours: [] };
  const sectionContours = {
    state: closed,
    presentedState: { ...closed, frame: frameIdentity(first), drawn: true, contour_count: 0 },
  };
  const tools = {
    cleanup: { status: 'never', session: 0, frame: null } as ReturnType<PngHost['tools']>['cleanup'],
    dragging: false, items: [] as AnnotationItem[], snapshot: EMPTY_ANNOTATION_SNAPSHOT as AnnotationSnapshot,
  };
  const view = {
    engine, sectionContours, getSectionClip: () => null,
    annotationSnapshot: () => tools.snapshot, nodeObject: () => lid,
  } as unknown as SceneView;
  const current = vi.fn(() => true);
  const host: PngHost = { view, preview, tools: () => tools, current };
  const link = { click: vi.fn(), download: '', href: '' };
  vi.stubGlobal('document', { createElement: vi.fn(() => link) });
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:inspection');
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const toBlob = vi.fn((done: BlobCallback) => done(png));
  const canvas = { toBlob } as unknown as HTMLCanvasElement;
  captureBase.mockImplementation(async (source) => ({ source, canvas }));

  const click = () => exportCoursePng(host);
  function present(change: Partial<PresentedFrame> = {}) {
    const prev = engine.presentedFrame;
    const frame = { ...prev, frameId: prev.frameId + 1, ...change };
    engine.presentedFrame = frame;
    sectionContours.presentedState.frame = frameIdentity(frame);
    if (tools.items.length) tools.snapshot = { ...tools.snapshot, frame: frameIdentity(frame), viewport: frame.viewport };
    for (const submit of [...frames]) submit(frame);
    return frame;
  }
  function released() {
    expect(frames.size).toBe(0);
    expect(geometry.size).toBe(0);
  }
  function discarded() {
    released();
    expect(create).not.toHaveBeenCalled();
    expect(link.click).not.toHaveBeenCalled();
  }
  return { engine, tools, sectionContours, lid, clear, geometry, preview, current, first, rect,
    click, present, released, discarded, link, create, revoke, canvas, toBlob };
}

void i18n.changeLanguage('zh-CN');

describe('manual course PNG export', () => {
  it('submits once on the next draw, keeps the frozen annotations during readback and revokes the URL', async () => {
    const r = setup();
    let finish!: () => void;
    captureBase.mockImplementationOnce((source) =>
      new Promise(resolve => { finish = () => resolve({ source, canvas: r.canvas }); }));
    const attempt = r.click();
    expect(r.engine.requestFrame).toHaveBeenCalledOnce();
    expect(captureBase).not.toHaveBeenCalled();
    const source = r.present();
    expect(captureBase).toHaveBeenCalledWith(source);
    r.released();
    r.tools.snapshot = { ...EMPTY_ANNOTATION_SNAPSHOT, frame: frameIdentity(source) };
    r.present({ camera: { ...source.camera, fovDeg: 55 } });
    await expect(r.click()).rejects.toThrow(/重复/);
    finish();
    expect((await attempt).frame).toBe(source);
    expect(captureBase).toHaveBeenCalledOnce();
    expect(composeAnnotations).toHaveBeenCalledExactlyOnceWith(r.canvas, source.viewport, EMPTY_ANNOTATION_SNAPSHOT);
    expect(r.toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/png');
    expect(r.create).toHaveBeenCalledExactlyOnceWith(png);
    expect(r.link).toMatchObject({ href: 'blob:inspection', download: 'inspection.png' });
    expect(r.link.click).toHaveBeenCalledOnce();
    expect(r.revoke).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(r.revoke).toHaveBeenCalledExactlyOnceWith('blob:inspection');
  });

  it.each(['active', 'pending'] as const)('refuses %s measurement without queuing or changing tools', async status => {
    const r = setup();
    r.tools.cleanup = { session: 3, status, frame: null };
    await expect(r.click()).rejects.toThrow(status === 'active' ? /退出测量/ : /清理/);
    expect(r.tools.cleanup.status).toBe(status);
    r.tools.cleanup = { status: 'clean', session: 3, frame: frameIdentity(r.first) };
    r.present();
    expect(r.engine.requestFrame).not.toHaveBeenCalled();
    expect(captureBase).not.toHaveBeenCalled();
    r.discarded();
    const manual = r.click();
    r.present();
    await manual;
    expect(r.link.click).toHaveBeenCalledOnce();
  });

  it('never queues a click made before the explode player binds, and permits a fresh manual retry', async () => {
    const r = setup();
    r.present({ explode: null });
    const attempt = r.click();
    r.present({ explode: r.first.explode });
    await expect(attempt).rejects.toThrow(/拆解/);
    expect(r.engine.requestFrame).not.toHaveBeenCalled();
    expect(captureBase).not.toHaveBeenCalled();
    r.discarded();
    const retry = r.click();
    r.present();
    await retry;
    expect(r.link.click).toHaveBeenCalledOnce();
  });

  it('stops before GPU submission if the player loses its plan after the click', async () => {
    const r = setup();
    const attempt = r.click();
    r.present({ explode: null });
    await expect(attempt).rejects.toThrow(/拆解/);
    expect(captureBase).not.toHaveBeenCalled();
    r.discarded();
  });

  it('allows rotation roundoff between clicks and draws, but always captures the exact submitted frame', async () => {
    const r = setup();
    const attempt = r.click();
    const source = r.present({ camera: {
      ...r.first.camera, up: [5.204170427930421e-18, 1, 0],
      viewMatrix: r.first.camera.viewMatrix.map((v, i) => i === 0 ? v - Number.EPSILON : v),
    } });
    await attempt;
    expect(captureBase).toHaveBeenCalledWith(source);
    expect(r.link.click).toHaveBeenCalledOnce();
  });

  it('rejects a real rotation before submission even without a position change', async () => {
    const r = setup();
    const attempt = r.click();
    r.present({ camera: { ...r.first.camera, up: [1e-8, 1, 0] } });
    await expect(attempt).rejects.toThrow(/稳定/);
    expect(captureBase).not.toHaveBeenCalled();
    r.discarded();
  });

  it.each(['camera', 'resize', 'pose', 'step', 'drag', 'contour', 'edit', 'cleanup', 'model', 'remount',
    'geometry', 'duplicate frame', 'transient disconnect', 'theme', 'ssao', 'seams', 'edges', 'visibility'])('rejects %s before submission', async change => {
    const r = setup();
    const attempt = r.click();
    const next: Partial<PresentedFrame> = {};
    switch (change) {
      case 'camera': Object.assign(next, { camera: { ...r.first.camera, fovDeg: 39 } }); break;
      case 'resize': r.rect.width = 700; break;
      case 'pose': r.engine.poseRevision++; break;
      case 'step': Object.assign(next, { explode: { ...r.first.explode, step: 1 } }); break;
      case 'drag': r.tools.dragging = true; break;
      case 'contour': r.sectionContours.state.state_version++; break;
      case 'edit': r.tools.items = [...r.tools.items]; break;
      case 'cleanup': r.tools.cleanup = { status: 'pending', session: 2, frame: null }; break;
      case 'model': r.engine.currentBindingId = 'replacement'; break;
      case 'remount': Object.assign(next, { viewportGeneration: 8 }); break;
      case 'theme': r.clear.set('black'); break;
      case 'ssao': r.engine.ssaoOn = false; break;
      case 'seams': r.engine.seamsShown = true; break;
      case 'edges': r.engine.edgesShown = false; break;
      case 'visibility': r.engine.nodeVisibility.set('lid', false); break;
      case 'geometry': for (const changed of r.geometry) changed(); break;
      case 'duplicate frame': Object.assign(next, { frameId: r.first.frameId }); break;
      case 'transient disconnect':
        r.preview.viewportCleared();
        r.preview.viewportApplied(r.preview.state);
        expect(r.preview.gate().allowed).toBe(true);
        break;
    }
    r.present(next);
    await expect(attempt).rejects.toThrow(/重试/);
    expect(captureBase).not.toHaveBeenCalled();
    r.discarded();
  });

  it('refuses changed visibility even with the same annotation list and camera', async () => {
    const r = setup();
    const note: AnnotationItem = { id: 'a', text: '圆孔', occurrenceKey: 'occ', nodeId: 'lid',
      localCadPointMm: [1, 2, 3], label_offset_local_mm: [4, 5, 6], anchor_world_mm_at_save: [1, 2, 3] };
    r.tools.items = [note];
    const hidden = { id: note.id, occurrenceKey: note.occurrenceKey, nodeId: note.nodeId };
    r.tools.snapshot = { ...EMPTY_ANNOTATION_SNAPSHOT, frame: frameIdentity(r.first), viewport: r.first.viewport,
      hidden: [{ ...hidden, reason: 'occluded' }] };
    const attempt = r.click();
    r.tools.snapshot = { ...r.tools.snapshot, hidden: [{ ...hidden, reason: 'behind-camera' }] };
    r.present();
    await expect(attempt).rejects.toThrow(/批注/);
    expect(captureBase).not.toHaveBeenCalled();
    r.discarded();
  });

  it.each(['workspace', 'notebook', 'binding', 'publish', 'reconnect', 'scene', 'unmount', 'viewport'])(
    'drops a finished file after %s changes during encoding', async change => {
      const r = setup();
      let finish!: BlobCallback;
      r.toBlob.mockImplementationOnce(callback => { finish = callback; });
      const attempt = r.click();
      r.present();
      await vi.advanceTimersByTimeAsync(0);
      expect(r.toBlob).toHaveBeenCalledOnce();
      await expect(r.click()).rejects.toThrow(/重复/);
      const replace = (patch: Record<string, unknown>) => {
        expect(r.preview.receive({ ...fixture.bound, ...patch })).toBe('applied');
        r.preview.viewportApplied(r.preview.state);
      };
      switch (change) {
        case 'workspace': replace({ workspace_id: 'new' }); break;
        case 'notebook': replace({ notebook_key: 'other.py' }); break;
        case 'binding': replace({ binding_id: 'replacement' }); break;
        case 'publish': replace({ model_publish_id: 2 }); break;
        case 'reconnect':
          r.preview.setConnected(false);
          r.preview.setConnected(true);
          r.preview.acceptInstance(fixture.bound.server_instance_id);
          r.preview.viewportApplied(r.preview.state);
          expect(r.preview.gate().allowed).toBe(true);
          break;
        case 'scene': r.engine.sceneGeneration++; break;
        case 'unmount': r.current.mockReturnValue(false); break;
        case 'viewport': r.present({ viewportGeneration: 8 }); break;
      }
      finish(png);
      await expect(attempt).rejects.toThrow(/模型/);
      r.discarded();
    });

  it.each(['request', 'source', 'read', 'compose', 'throw', 'null', 'empty', 'mime', 'timeout'])(
    'never delivers on %s failure and releases ownership for a manual retry', async failure => {
      const r = setup();
      let late!: BlobCallback;
      switch (failure) {
        case 'request': r.engine.requestFrame.mockImplementationOnce(() => { throw Error('request'); }); break;
        case 'source': captureBase.mockResolvedValueOnce({ source: r.first, canvas: r.canvas }); break;
        case 'read': captureBase.mockRejectedValueOnce(Error('read')); break;
        case 'compose': vi.mocked(composeAnnotations).mockImplementationOnce(() => { throw Error('compose'); }); break;
        case 'throw': r.toBlob.mockImplementationOnce(() => { throw Error('encode'); }); break;
        case 'null': r.toBlob.mockImplementationOnce(done => done(null)); break;
        case 'empty': r.toBlob.mockImplementationOnce(done => done(new Blob([], { type: 'image/png' }))); break;
        case 'mime': r.toBlob.mockImplementationOnce(done => done(new Blob(['jpg'], { type: 'image/jpeg' }))); break;
        case 'timeout': r.toBlob.mockImplementationOnce(done => { late = done; }); break;
      }
      const rejected = expect(r.click()).rejects.toThrow();
      r.present();
      if (failure === 'timeout') {
        await vi.advanceTimersByTimeAsync(15001);
        late(png);
      }
      await rejected;
      r.discarded();
      const retry = r.click();
      r.present();
      await retry;
      expect(r.link.click).toHaveBeenCalledOnce();
    });

  it('times out a missing presentation, ignores its late frame and leaves no pending capture', async () => {
    const r = setup();
    const attempt = r.click();
    await expect(r.click()).rejects.toThrow(/重复/);
    const rejected = expect(attempt).rejects.toThrow(/超时/);
    await vi.advanceTimersByTimeAsync(10001);
    await rejected;
    r.present();
    r.discarded();
    expect(captureBase).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
