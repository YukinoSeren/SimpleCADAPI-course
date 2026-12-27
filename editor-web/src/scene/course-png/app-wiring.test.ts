import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

import { App } from '../../App';
import * as panel from '../../components/AnnotationsPanel';
import * as records from '../../lib/inspection-session';
import * as png from './useCoursePng';

// The editor normally subscribes to these external stores in the browser.
// Use their actual snapshot getters during the server render, without starting a workspace.
vi.mock('react', async importOriginal => {
  const react = await importOriginal<typeof import('react')>();
  return {
    ...react,
    useSyncExternalStore: <T>(subscribe: (listener: () => void) => () => void, get: () => T) =>
      react.useSyncExternalStore(subscribe, get, get),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(['apply', 'rollback'])('wires the PNG control before the editor writes the %s state', async phase => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
  const beforeRestore = vi.fn();
  const actual = png.useCoursePng;
  const usePng = vi.spyOn(png, 'useCoursePng').mockImplementation(function useObservedPng(editor) {
    const control = actual(editor);
    return {
      download: control.download,
      beforeRestore() {
        beforeRestore();
        control.beforeRestore();
      },
    };
  });
  const annotations = vi.spyOn(panel, 'AnnotationsPanel').mockReturnValue(null);
  renderToStaticMarkup(createElement(App));
  const [[editor]] = usePng.mock.calls;
  const [[buttons]] = annotations.mock.calls;
  expect(buttons.onExportPng).toBe(usePng.mock.results[0].value.download);
  expect(editor.recordBusy.current).toBe(false);
  expect(editor.importId()).toBeNull();
  expect(editor.tools()).toMatchObject({ items: [], dragging: false, cleanup: { status: 'never' } });

  const cancelAnimation = vi.fn();
  const setAnnotations = vi.fn();
  const requestFrame = vi.fn();
  editor.viewRef.current = {
    engine: { requestFrame, presentedFrame: { viewportGeneration: 2, frameId: 18 } },
    rig: { cancelAnimation, snapshotAnimation: () => null },
    clearSectionClip: vi.fn(), getCameraState: () => null, setCameraState: vi.fn(), setAnnotations,
  } as unknown as NonNullable<typeof editor.viewRef.current>;
  const plan = { annotations: [], camera: {
    position: [0, 0, 1], target: [0, 0, 0], up: [0, 1, 0],
    fov_deg: 45, width: 800, height: 600,
  } } as unknown as records.ImportPlan;
  // Drive the actual App callbacks without a server or the cost of a second model-revision test.
  let duringImport;
  vi.spyOn(records, 'performInspectionImport').mockImplementation(async (_read, coordinator, hooks) => {
    const owner = coordinator.begin('pair');
    duringImport = {
      busy: editor.recordBusy.current,
      operation: editor.importId(),
      refusal: await buttons.onExportPng!().catch(error => error.message),
    };
    const snapshot = hooks.snapshot(owner);
    hooks.apply(plan, snapshot, owner);
    if (phase === 'apply') return { owner, kind: 'imported', plan };
    hooks.rollback(snapshot, plan, owner, Error('interrupted'));
    return { owner, kind: 'commit-failed', message: 'interrupted', rolledBack: true };
  });
  await buttons.onImportRecord!(new File([], 'pair.json'));
  expect(duringImport).toEqual({ busy: true, operation: 1, refusal: expect.stringMatching(/inspection record operation/) });
  expect(editor.recordBusy.current).toBe(false);
  expect(beforeRestore).toHaveBeenCalledTimes(phase === 'apply' ? 1 : 2);
  expect(requestFrame).toHaveBeenCalledTimes(phase === 'apply' ? 1 : 2);
  expect(beforeRestore.mock.invocationCallOrder[0]).toBeLessThan(cancelAnimation.mock.invocationCallOrder[0]);
  if (phase === 'rollback') {
    expect(beforeRestore.mock.invocationCallOrder[1]).toBeGreaterThan(requestFrame.mock.invocationCallOrder[0]);
    expect(beforeRestore.mock.invocationCallOrder[1]).toBeLessThan(setAnnotations.mock.invocationCallOrder[1]);
  }
});
