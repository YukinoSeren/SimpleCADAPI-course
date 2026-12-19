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
});
