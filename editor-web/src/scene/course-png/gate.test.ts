import i18n from '../../i18n';
import { Matrix4, PerspectiveCamera } from 'three';
import { describe, expect, it } from 'vitest';

import fixture from '../../../../test/fixtures/preview_state/pair.json';
import { parsePreviewState, type PreviewState } from '../../lib/preview-state';
import { bindingIdentityFromPreviewState, type SectionContourState } from '../../lib/section';
import { EMPTY_ANNOTATION_SNAPSHOT, evaluateAnnotations, type AnnotationItem } from '../annotation-layer';
import { frameIdentity, type PresentedFrame } from '../presented-frame';
import { deriveWorldSectionPlane, type SectionClipState } from '../section-clip';
import type { PresentedSectionContourState } from '../section-contour-layer';
import { checkFrame, checkManualRequest, type GateInput } from './gate';

const session = {
  serverInstanceId: 'editor', workspaceId: 'work', notebookKey: 'tube.py',
  kernelEpoch: 1, activationEpoch: 4, modelPublishId: 2,
};
const state: PreviewState = {
  ...session, bindingId: 'model', bindingStatus: 'ready', modelSource: 'kernel',
  publishStatus: 'complete', publishReason: null, transportSeq: 2,
  plan: null, planStatus: 'absent', planRevision: null, planError: null,
};
const viewport = { widthCss: 800, heightCss: 600, originCss: [120, 80], pixelRatio: 2, drawingBuffer: [1600, 1200] } as const;
const matrix = new Matrix4();
const camera = new PerspectiveCamera(45, 4 / 3, 0.01, 10);
camera.position.z = 1;
camera.updateMatrixWorld();
const frame: PresentedFrame = {
  viewportGeneration: 2, frameId: 8, sceneGeneration: 1, poseRevision: 3, backend: 'WebGL2',
  binding: { session, bindingId: 'model', bindingStatus: 'ready' },
  root: matrix.elements, poses: new Map([['tube', { display: matrix.elements, assembled: matrix.elements }]]),
  camera: {
    position: [0, 0, 1], target: [0, 0, 0], up: [0, 1, 0], projection: 'perspective',
    viewMatrix: camera.matrixWorldInverse.elements, projectionMatrix: camera.projectionMatrix.elements,
    matrixWorld: camera.matrixWorld.elements, fovDeg: 45, near: 0.01, far: 10, clipDepth: 'minus-one-to-one',
  },
  viewport, explode: null,
};
const identity = frameIdentity(frame);
const note: AnnotationItem = {
  id: 'note', text: '复核孔口', nodeId: 'tube', occurrenceKey: 'occ', bindingId: 'model',
  label_offset_local_mm: [50, 0, 0], localCadPointMm: [0, 0, 30], anchor_world_mm_at_save: [0, 0, 30],
};

function input(phase: 'ready' | 'empty' | 'closed' = 'ready', z = 30) {
  const active = phase !== 'closed';
  const ready = phase === 'ready';
  const plane = { origin_mm: [0, 0, z], normal: [0, 0, 1] } as const;
  const clip: SectionClipState | null = active ? {
    nodeId: 'tube', localOriginMm: [...plane.origin_mm], localNormal: [...plane.normal], revision: 17,
    poseRevision: 2, planeWorld: deriveWorldSectionPlane(plane.origin_mm, plane.normal, matrix, matrix),
  } : null;
  const shared = {
    active, phase, source: 'formal' as const, section_status: phase === 'closed' ? null : phase,
    section_session_id: active ? 'session' : null, plane_revision: 8, request_id: active ? 5 : null,
    reused_from_plane_revision: null, raw_edge_count: active ? Number(ready) : null,
    raw_vertex_count: active ? Number(ready) * 2 : null,
    area_valid: false, material_area: null, error_code: null, message: null, state_version: 12,
  };
  const binding = bindingIdentityFromPreviewState(state)!;
  const section: SectionContourState = {
    ...shared, binding, plane: active ? plane : null,
    target: active ? { nodeId: 'tube', occurrence_key: 'occ' } : null,
    contours: ready ? [{ closed: false, area: null, index: 0, samples_3d: [[1, 0, z], [2, 0, z]] }] : [],
  };
  const presented: PresentedSectionContourState = {
    ...shared, ...binding, frame: identity, nodeId: clip?.nodeId ?? null,
    occurrence_key: section.target?.occurrence_key ?? null, drawn: true, contour_count: section.contours.length,
    closed_contour_count: 0, open_contour_count: section.contours.length,
  };
  return {
    frame, gate: { allowed: true, state }, viewport, section, presented, clip,
    cleanup: { status: 'never', session: 0, frame: null }, dragging: false,
    items: [], annotations: EMPTY_ANNOTATION_SNAPSHOT,
  } satisfies GateInput;
}

void i18n.changeLanguage('zh-CN');

describe('course PNG admission before readback', () => {
  it('accepts an ordinary model without notes, and open contours without a calculated area', () => {
    checkFrame(input('closed'));
    checkFrame(input());
  });

  it.each([-5, 65])('requires a drawn, confirmed 0/0 empty section at z=%i mm', z => {
    const current = input('empty', z);
    checkFrame(current);
    for (const change of [{ raw_vertex_count: 1 }, { raw_edge_count: null }, { raw_edge_count: 2 }, { drawn: false }]) {
      expect(() => checkFrame({ ...current, presented: { ...current.presented, ...change } })).toThrow();
    }
  });

  it.each([
    'idle', 'dragging', 'debouncing', 'pending', 'query_error', 'protocol_error', 'contact_only',
    'precision_unmet', 'incomplete', 'budget_exceeded', 'solve_failed', 'filtered_empty',
  ] as const)('rejects %s even if an old ready record is still displayed', phase => {
    const current = input();
    expect(() => checkFrame({ ...current, section: { ...current.section, phase } })).toThrow(/重试/);
  });

  it('rejects a live slider press before its first movement and a new response before its first paint', () => {
    const current = input();
    expect(() => checkFrame({ ...current, dragging: true })).toThrow(/拖动/);
    expect(() => checkFrame({ ...current, section: { ...current.section, state_version: 13 } })).toThrow(/尚未呈现/);
    expect(() => checkFrame({ ...input('closed'), presented: current.presented })).toThrow();
  });

  it('checks the frame, source, query identity, drawing and exact contour count', () => {
    const current = input();
    const changes: Partial<PresentedSectionContourState>[] = [
      { frame: { ...identity, frameId: 7 } }, { source: 'injected' }, { drawn: false },
      { occurrence_key: 'other' }, { nodeId: 'other' }, { request_id: 4 }, { section_session_id: 'old' },
      { plane_revision: 7 }, { reused_from_plane_revision: 4 }, { contour_count: 0 }, { binding_id: 'old' },
    ];
    for (const change of changes) {
      expect(() => checkFrame({ ...current, presented: { ...current.presented, ...change } })).toThrow();
    }
  });

  it('compares the actual local and world clip with the frame even when the target did not move', () => {
    const current = input();
    const clip = current.clip!;
    const planeWorld = clip.planeWorld.clone();
    planeWorld.constant += 0.001;
    expect(() => checkFrame({ ...current, clip: null })).toThrow();
    expect(() => checkFrame({ ...current, clip: { ...clip, localNormal: [0, 0, -1] } })).toThrow();
    expect(() => checkFrame({ ...current, clip: { ...clip, planeWorld } })).toThrow(/拆解姿态/);
  });

  it('rejects a revoked publish gate or another session with a reused binding id', () => {
    const current = input('closed');
    expect(() => checkFrame({ ...current, gate: { allowed: false, reason: 'disconnected' } })).toThrow();
    for (const change of [{ kernelEpoch: 5 }, { notebookKey: 'pair.py' }, { bindingId: 'new' }, { modelPublishId: 4 }]) {
      expect(() => checkFrame({ ...current, gate: { allowed: true, state: { ...state, ...change } } })).toThrow();
    }
  });

  it('requires the presented plan revision exactly when the published model has a plan', () => {
    const current = input('closed');
    const parsed = parsePreviewState(fixture.bound);
    if (!parsed.ok) throw new Error(parsed.error);
    const gate = { allowed: true, state: parsed.value } as const;
    const binding = { session: parsed.value, bindingId: fixture.bound.binding_id, bindingStatus: 'ready' } as const;
    const pair = { ...frame, binding };
    const sectionBinding = bindingIdentityFromPreviewState(parsed.value)!;
    const bound = {
      ...current, gate, frame: pair,
      section: { ...current.section, binding: sectionBinding },
      presented: { ...current.presented, ...sectionBinding, frame: frameIdentity(pair) },
    };
    const explode = { planRevision: fixture.bound.plan_revision, step: 0, stepCount: 1, settled: true };
    expect(() => checkFrame(bound)).toThrow(/拆解/);
    expect(() => checkFrame({ ...current, frame: { ...frame, explode } })).toThrow(/拆解/);
    const stale = { ...explode, planRevision: 'old' };
    expect(() => checkFrame({ ...bound, frame: { ...bound.frame, explode: stale } })).toThrow(/拆解/);
    checkFrame({ ...bound, frame: { ...bound.frame, explode } });
    checkFrame(current);
  });

  it('refuses live viewport changes before capture', () => {
    const changes: Partial<PresentedFrame['viewport']>[] = [
      { originCss: [121, 80] }, { widthCss: 810 }, { heightCss: 0 }, { drawingBuffer: [800, 600] }, { pixelRatio: 1 },
    ];
    for (const change of changes) {
      expect(() => checkFrame({ ...input(), viewport: { ...viewport, ...change } })).toThrow(/视口/);
    }
  });

  it('gives active measurement priority while a record is being restored', () => {
    expect(() => checkManualRequest('active', true)).toThrow(/先退出测量/);
    expect(() => checkManualRequest('clean', true)).toThrow(/检查记录/);
    expect(() => checkManualRequest('never', false)).not.toThrow();
  });

  it('never exits measurement or waits for cleanup, and permits C and later P', () => {
    const current = input();
    const cleanup = { status: 'clean', session: 3, frame: identity } as const;
    checkFrame({ ...current, cleanup });
    checkFrame({ ...current, cleanup: { ...cleanup, frame: { ...identity, frameId: 5 } } });
    expect(() => checkFrame({ ...current, cleanup: { ...cleanup, status: 'active', frame: null } })).toThrow(/先退出测量/);
    expect(() => checkFrame({ ...current, cleanup: { ...cleanup, status: 'pending', frame: null } })).toThrow(/清理/);
    for (const change of [{ frameId: 9 }, { bindingId: 'old' }, { viewportGeneration: 1 }]) {
      expect(() => checkFrame({ ...current, cleanup: { ...cleanup, frame: { ...identity, ...change } } })).toThrow(/清理/);
    }
  });

  it.each(['clipped', 'occluded', 'behind-camera'] as const)(
    'permits IA-04 visibility decisions for a %s anchor', reason => {
      const current = input('closed');
      const annotations = { ...EMPTY_ANNOTATION_SNAPSHOT, frame: identity, viewport, hidden: [{ id: note.id, reason }] };
      checkFrame({ ...current, items: [note], annotations });
    },
  );

  it.each(['model-changed', 'unverified', 'missing-node', 'unavailable'] as const)(
    'rejects the entire image when one of two annotations is %s', reason => {
      const current = input('closed');
      const shown = evaluateAnnotations([note], frame, {
        getSectionClip: () => null, nearestVisibleSurface: () => null, keepsPoint: () => true,
        nodeOccurrence: () => ({ occurrenceKey: 'occ', definitionBindingKey: 'tube' }),
      });
      expect(shown.visible).toHaveLength(1);
      const items = [note, { ...note, id: 'other' }];
      const annotations = { ...shown, hidden: [{ id: 'other', reason }] };
      expect(() => checkFrame({ ...current, items, annotations })).toThrow(
        reason === 'unavailable' ? /尚未在当前视口呈现/ : /核对模型和批注/,
      );
    },
  );

  it('uses the actual IA-04 snapshot and detects edits pending its next evaluation', () => {
    const current = input();
    const items = [note];
    const annotations = evaluateAnnotations(items, frame, {
      getSectionClip: () => current.clip, nearestVisibleSurface: () => null,
      keepsPoint: () => true, nodeOccurrence: () => ({ occurrenceKey: 'occ', definitionBindingKey: 'tube' }),
    });
    expect(annotations.visible).toHaveLength(1);
    const ready = { ...current, items, annotations };
    checkFrame(ready);
    expect(() => checkFrame({ ...ready, items: [{ ...note, text: '已修改' }] })).toThrow(/批注/);
    expect(() => checkFrame({ ...ready, annotations: EMPTY_ANNOTATION_SNAPSHOT })).toThrow(/批注/);
    expect(() => checkFrame({ ...ready, items: [] })).toThrow(/批注/);
    expect(() => checkFrame({ ...ready, clip: { ...current.clip!, revision: 18 } })).toThrow(/批注/);
    expect(() => checkFrame({ ...ready, annotations: { ...annotations, frame: { ...identity, frameId: 7 } } })).toThrow(/批注/);
    checkFrame({ ...ready, annotations: { ...annotations, visible: [], hidden: [{ id: note.id, reason: 'occluded' }] } });
  });
});
