import { act, createElement, createRef, useImperativeHandle } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { PreviewStateStore } from '../../lib/preview-state';
import { exportCoursePng, type PngHost } from './export';
import { useCoursePng } from './useCoursePng';

vi.mock('./export', () => ({ exportCoursePng: vi.fn() }));

type Editor = Parameters<typeof useCoursePng>[0];
type Control = ReturnType<typeof useCoursePng>;

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function setup() {
  // The probe renders no DOM nodes. React still subscribes to the root's events and checks focus
  // during commits. Use the real client renderer so layout-effect cleanup runs on updates/unmount.
  const ownerDocument = { addEventListener() {}, activeElement: null };
  vi.stubGlobal('window', { document: ownerDocument, HTMLIFrameElement: class {} });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot({ nodeType: 11, ownerDocument, addEventListener() {} } as unknown as DocumentFragment);
  function unmount() {
    act(() => root.unmount());
    dispose = undefined;
  }
  dispose = unmount;

  const engine = {
    presentedFrame: { viewportGeneration: 2, frameId: 18 },
    domElement: { isConnected: true },
  };
  const view = { engine } as unknown as PngHost['view'];
  const live = { importId: null as number | null, measuring: false, dragging: false };
  const editor: Editor = {
    enabled: true,
    notebook: 'pair.py',
    viewRef: { current: view },
    preview: new PreviewStateStore(),
    recordBusy: { current: false },
    importId: () => live.importId,
    tools: () => ({
      dragging: live.dragging, items: [],
      cleanup: { status: live.measuring ? 'active' : 'never', session: 1, frame: null },
    }),
  };
  const control = createRef<Control>();
  function Probe(props: Editor) {
    const api = useCoursePng(props);
    useImperativeHandle(control, () => api, [api]);
    return null;
  }
  function render(patch: Partial<Editor> = {}) {
    Object.assign(editor, patch);
    act(() => root.render(createElement(Probe, editor)));
  }
  render();
  return {
    editor, engine, live, render, unmount,
    download: () => control.current!.download(),
    beforeRestore: () => control.current!.beforeRestore(),
  };
}

it('checks live measurement before record busy and never queues a rejected download', async () => {
  const r = setup();
  r.editor.recordBusy.current = true;
  r.live.measuring = true;
  await expect(r.download()).rejects.toThrow(/Exit measurement first/);
  r.live.measuring = false;
  await expect(r.download()).rejects.toThrow(/inspection record operation/);
  r.editor.recordBusy.current = false;
  expect(exportCoursePng).not.toHaveBeenCalled();
  await r.download();
  expect(exportCoursePng).toHaveBeenCalledOnce();
});

it('requires a ready editor with an open notebook and a viewport', async () => {
  const r = setup();
  r.render({ enabled: false });
  await expect(r.download()).rejects.toThrow(/code editor viewport/);
  r.render({ enabled: true, notebook: null });
  await expect(r.download()).rejects.toThrow(/code editor viewport/);
  r.render({ notebook: 'next.py' });
  r.editor.viewRef.current = null;
  await expect(r.download()).rejects.toThrow(/code editor viewport/);
  expect(exportCoursePng).not.toHaveBeenCalled();
});

it('waits for a later frame after both apply and rollback, even without annotations', async () => {
  const r = setup();
  const show = (frameId: number) => { r.engine.presentedFrame = { viewportGeneration: 2, frameId }; };
  r.beforeRestore();
  await expect(r.download()).rejects.toThrow(/restored view/);
  show(19);
  r.beforeRestore(); // rollback after a partially applied import
  for (const id of [18, 19]) {
    show(id);
    await expect(r.download()).rejects.toThrow(/restored view/);
  }
  show(20);
  expect(exportCoursePng).not.toHaveBeenCalled();
  await r.download();
  expect(exportCoursePng).toHaveBeenCalledOnce();
});

it('allows a new viewport with a lower frame counter', async () => {
  const r = setup();
  r.beforeRestore();
  r.engine.presentedFrame = { viewportGeneration: 3, frameId: 1 };
  await r.download();
  expect(exportCoursePng).toHaveBeenCalledOnce();
});

it.each(['unmount', 'document', 'mode', 'detached', 'replacement', 'import', 'busy'])(
  'revokes the in-flight host on %s', async reason => {
    const r = setup();
    const operation = r.download();
    const [[host]] = vi.mocked(exportCoursePng).mock.calls;
    expect(host.current()).toBe(true);
    expect(host.view).toBe(r.editor.viewRef.current);
    expect(host.preview).toBe(r.editor.preview);
    r.live.dragging = true;
    expect(host.tools().dragging).toBe(true);
    switch (reason) {
      case 'unmount': r.unmount(); break;
      case 'document': r.render({ notebook: 'other.py' }); r.render({ notebook: 'pair.py' }); break;
      case 'mode': r.render({ enabled: false }); r.render({ enabled: true }); break;
      case 'detached': r.engine.domElement.isConnected = false; break;
      case 'replacement': r.editor.viewRef.current = { engine: r.engine } as unknown as PngHost['view']; break;
      case 'import': r.live.importId = 2; break;
      case 'busy': r.editor.recordBusy.current = true; break;
    }
    expect(host.current()).toBe(false);
    await operation;
  },
);
