import { afterEach, describe, expect, it, vi } from 'vitest';
import fixture from '../../../test/fixtures/preview_state/pair.json';
import type { SceneView } from '../scene/scene-view';
import { PreviewStateStore } from './preview-state';
import { SectionQueries } from './section-queries';
import type { SectionClipSnapshotLike } from './section';
import { querySectionContours } from './section-transport';

// Exercise the actual gate and controller without a graphics context.
vi.mock('../scene/section-contour-layer', () => ({
  SectionContourLayer: class {
    bindController() {}
    dispose() {}
  },
}));
vi.mock('./section-transport', () => ({ querySectionContours: vi.fn() }));

const transport = vi.mocked(querySectionContours);
const target = 'node/lid';
const at = (z: number): SectionClipSnapshotLike => ({
  nodeId: target, localOriginMm: [0, 0, z], localNormal: [0, 0, 1],
});

function setup(shown = true) {
  const preview = new PreviewStateStore();
  preview.setConnected(true);
  preview.acceptInstance(fixture.bound.server_instance_id);
  preview.receive(fixture.bound);
  if (shown) preview.viewportApplied(preview.state);
  let plane: SectionClipSnapshotLike | null = null;
  let onChange: (() => void) | undefined;
  const engine = {
    currentBindingId: fixture.bound.binding_id,
    nodeOccurrence: vi.fn(() => ({ occurrenceKey: 'occ/lid' })),
  };
  const lookup = vi.fn<() => string | null>(() => target);
  const view = {
    engine, nodeIdForOccurrence: lookup,
    getSectionClip: () => plane,
    onSectionClipChanged(listener: () => void) {
      onChange = listener;
      return () => { onChange = undefined; };
    },
  };
  const queries = new SectionQueries(view as unknown as SceneView, preview);
  const clip = (next: SectionClipSnapshotLike | null) => { plane = next; onChange?.(); };
  transport.mockImplementation(async ({ origin_mm: _origin, normal: _normal, ...identity }) => ({
    ...identity, ok: true, section_status: 'empty', contours: [], area_valid: false,
    material_area: null, raw_edge_count: 0, raw_vertex_count: 0,
  }));
  return { preview, engine, lookup, queries, clip };
}

afterEach(() => transport.mockReset());

describe('formal sections on the applied viewport', () => {
  it('requires a displayed preview and a matching frame binding before dispatch', async () => {
    const { queries, clip, preview, engine } = setup(false);
    clip(at(1));
    expect((await queries.commit()).error_code).toBe('not_ready');
    engine.currentBindingId = 'old';
    preview.viewportApplied(preview.state);
    expect((await queries.commit()).error_code).toBe('not_ready');
    expect(transport).not.toHaveBeenCalled();
    engine.currentBindingId = fixture.bound.binding_id;
    clip(at(2));
    clip(at(3));
    expect(transport).not.toHaveBeenCalled();
    expect(await queries.commit()).toMatchObject({ phase: 'empty', source: 'formal' });
    expect(transport.mock.calls[0][0]).toMatchObject({
      occurrence_key: 'occ/lid', binding_id: fixture.bound.binding_id, origin_mm: [0, 0, 3],
    });
    preview.setConnected(false);
    expect(queries.state).toMatchObject({ binding: null, phase: 'idle', request_id: null });
    expect((await queries.commit()).error_code).toBe('not_ready');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('requires an unambiguous reverse mapping and retires a reused node id', async () => {
    const { queries, clip, lookup, engine } = setup();
    clip(at(2));
    const first = await queries.commit();
    engine.nodeOccurrence.mockReturnValue({ occurrenceKey: 'occ/other' });
    const second = await queries.commit();
    expect(second.target?.occurrence_key).toBe('occ/other');
    expect(second.section_session_id).not.toBe(first.section_session_id);
    for (const ambiguous of [null, 'node/other']) {
      lookup.mockReturnValue(ambiguous);
      expect(await queries.commit()).toMatchObject({ error_code: 'not_ready', target: null });
    }
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('keeps an oblique local plane through pose changes without normalizing it again', async () => {
    const { queries, clip } = setup();
    const oblique = { ...at(1), localNormal: [0, 0.6507913734559686, 0.7592566023652967] as const };
    clip(oblique);
    const settled = await queries.commit();
    expect(settled.phase).toBe('empty');
    clip(structuredClone(oblique));
    expect(queries.state).toBe(settled);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('retires an in-flight request on drag even when returning to the same plane', async () => {
    const { queries, clip } = setup();
    let finish!: (reply: unknown) => void;
    transport.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    clip(at(1));
    const previous = queries.commit();
    const [old, signal] = transport.mock.calls[0];
    clip(at(2));
    clip(at(1));
    expect(signal.aborted).toBe(true);
    expect(transport).toHaveBeenCalledTimes(1);
    const current = await queries.commit();
    expect(current.plane_revision).toBeGreaterThan(old.plane_revision);
    expect(current.request_id).not.toBe(old.request_id);
    finish({ ...old, ok: true, section_status: 'ready' });
    await previous;
    expect(queries.state).toBe(current);
    clip(null);
    expect(queries.state.phase).toBe('closed');
  });

  it('aborts work on republication and detaches both subscriptions on disposal', async () => {
    const { queries, clip, preview, engine } = setup();
    clip(at(1));
    const previous = queries.commit();
    preview.receive({ ...fixture.bound, model_publish_id: 2, transport_seq: 5, binding_id: 'new' });
    expect(transport.mock.calls[0][1].aborted).toBe(true);
    await previous;
    expect(queries.state.binding).toBeNull();
    engine.currentBindingId = 'new';
    preview.viewportApplied(preview.state);
    const latest = queries.commit();
    expect(transport.mock.calls[1][0].binding_id).toBe('new');
    queries.dispose();
    expect(transport.mock.calls[1][1].aborted).toBe(true);
    await latest;
    engine.nodeOccurrence.mockClear();
    clip(at(4));
    preview.viewportCleared();
    expect(engine.nodeOccurrence).not.toHaveBeenCalled();
  });

  it('coalesces rapid scheduleCommit nudges (~120 ms) and reports not_ready when target identity is missing', async () => {
    vi.useFakeTimers();
    try {
      const { queries, clip, lookup } = setup();
      clip(at(10));
      const s1 = queries.scheduleCommit({ debounceMs: 120 });
      expect(s1.phase).toBe('debouncing');

      vi.advanceTimersByTime(60);
      clip(at(11));
      queries.scheduleCommit({ debounceMs: 120 });

      vi.advanceTimersByTime(60);
      clip(at(12));
      queries.scheduleCommit({ debounceMs: 120 });
      expect(transport).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(120);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(transport.mock.calls[0][0].origin_mm).toEqual([0, 0, 12]);
      expect(queries.state.phase).toBe('empty');

      // Missing/ambiguous occurrence mapping reports `not_ready` consistently with `commit()`.
      lookup.mockReturnValue(null);
      clip(at(15));
      const blocked = queries.scheduleCommit({ debounceMs: 120 });
      expect(blocked).toMatchObject({ phase: 'query_error', error_code: 'not_ready', target: null });
      await vi.advanceTimersByTimeAsync(200);
      expect(transport).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reuses the validated snapshot on cancelDrag (after restoring clip), rejects stale 35 mm / old 30 mm replies, and requeries when unsettled', async () => {
    vi.useFakeTimers();
    try {
      const { queries, clip } = setup();
      const readyContour = [
        { index: 0, closed: true as const, role: 'material' as const, area: 1256.6, samples_3d: [[20, 0, 30], [0, 20, 30], [-20, 0, 30]] as const },
      ];
      let resolveOld30!: (reply: unknown) => void;
      transport.mockImplementationOnce(() => new Promise((resolve) => { resolveOld30 = resolve; }));

      // Round 1 at 30 mm (never resolves until much later)
      clip(at(30));
      const old30Promise = queries.commit();
      const [old30Req] = transport.mock.calls[0];

      // Round 2 at 30 mm settles cleanly as validated ready snapshot
      transport.mockImplementationOnce(async ({ origin_mm: _o, normal: _n, ...identity }) => ({
        ...identity, ok: true, section_status: 'ready', contours: readyContour,
        area_valid: true, material_area: 804.24, raw_edge_count: 2, raw_vertex_count: 2,
      }));
      const settled30 = await queries.commit();
      expect(settled30.phase).toBe('ready');
      expect(settled30.material_area).toBe(804.24);

      // Drag from 30 -> 35 mm, then cancel in the fixed order: restore clip(30) first, then cancelDrag()
      clip(at(35));
      expect(queries.state.phase).toBe('dragging');
      expect(queries.state.contours).toHaveLength(0);

      clip(at(30));
      const restored = queries.cancelDrag();
      expect(transport).toHaveBeenCalledTimes(2); // snapshot reused, no extra query
      expect(restored.phase).toBe('ready');
      expect(restored.plane?.origin_mm).toEqual([0, 0, 30]);
      expect(restored.reused_from_plane_revision).toBe(settled30.plane_revision);
      expect(restored.plane_revision).toBeGreaterThan(settled30.plane_revision);

      // Late old-round 30 mm reply cannot overwrite the restored snapshot
      resolveOld30({
        ...old30Req, ok: true, section_status: 'empty', contours: [],
        area_valid: false, material_area: null, raw_edge_count: 0, raw_vertex_count: 0,
      });
      await old30Promise;
      expect(queries.state).toBe(restored);
      expect(queries.state.material_area).toBe(804.24);

      // Unsettled debounced nudge (31 mm < 120 ms) followed by drag to 35 mm -> restore 31 mm + cancelDrag() requeries 31 mm
      clip(at(31));
      queries.scheduleCommit({ debounceMs: 120 });
      vi.advanceTimersByTime(40);
      clip(at(35));
      expect(queries.state.phase).toBe('dragging');
      clip(at(31));
      queries.cancelDrag();
      await Promise.resolve();
      expect(transport).toHaveBeenCalledTimes(3);
      expect(transport.mock.calls[2][0].origin_mm).toEqual([0, 0, 31]);
      expect(queries.state.plane?.origin_mm).toEqual([0, 0, 31]);
    } finally {
      vi.useRealTimers();
    }
  });
});
