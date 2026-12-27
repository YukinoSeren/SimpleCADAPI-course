import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { ANNOTATION_STYLE, annotationArrowPoints, layoutAnnotationLabel, type AnnotationItem, type AnnotationSnapshot, type VisibleAnnotation } from '@/scene/annotation-layer';
import { AnnotationsOverlayContent } from './AnnotationsOverlay';
import { AnnotationsPanel } from './AnnotationsPanel';

const ITEM: AnnotationItem = {
  id: 'note-1',
  text: '检查此孔',
  occurrenceKey: 'occ/pair/lid',
  nodeId: 'node/pair/lid',
  entityId: 'entity/cube/face/f-3',
  topologyToken: 'f-3',
  localCadPointMm: [10, 20, 30],
  label_offset_local_mm: [6, 6, 0],
  poseRevision: 1,
  anchor_world_mm_at_save: [10, 20, 30],
};

const VISIBLE: VisibleAnnotation = {
  id: 'note-1',
  text: '检查此孔',
  occurrenceKey: 'occ/pair/lid',
  nodeId: 'node/pair/lid',
  localCadPointMm: [10, 20, 30],
  label_offset_local_mm: [6, 6, 0],
  anchorWorldM: [0.01, 0.02, 0.03],
  labelWorldM: [0.016, 0.026, 0.03],
  anchorCss: [400, 300],
  labelCss: [430, 270],
  anchorClientCss: [520, 380],
  labelClientCss: [550, 350],
  anchorDepthM: 1,
  surfaceDepthM: 1,
  labelBox: layoutAnnotationLabel('检查此孔', ANNOTATION_STYLE),
};

const SNAPSHOT: AnnotationSnapshot = {
  frame: {
    viewportGeneration: 1, frameId: 2, sceneGeneration: 1, poseRevision: 1,
    bindingId: 'server-a:1.1.1', serverInstanceId: 'server-a',
  },
  viewport: { originCss: [120, 80], widthCss: 800, heightCss: 600, pixelRatio: 2, drawingBuffer: [1600, 1200] },
  section: { nodeId: 'node/pair/lid', revision: 1, poseRevision: 1 },
  visible: [VISIBLE],
  hidden: [],
  style: ANNOTATION_STYLE,
};

function panel(overrides: Partial<Parameters<typeof AnnotationsPanel>[0]> = {}) {
  return renderToStaticMarkup(createElement(AnnotationsPanel, {
    annotations: [],
    active: false,
    draft: null,
    editing: null,
    hint: null,
    inputRef: () => {},
    onChangeDraft: () => {},
    onSubmitDraft: () => {},
    onCancelDraft: () => {},
    onChangeEdit: () => {},
    onSubmitEdit: () => {},
    onCancelEdit: () => {},
    onEdit: () => {},
    onDelete: () => {},
    onStop: () => {},
    ...overrides,
  }));
}

describe('annotations panel', () => {
  it('renders nothing when there is no note, draft, edit or prompt', () => {
    expect(panel()).toBe('');
  });

  it('shows the pick prompt and exit button while annotating', () => {
    const html = panel({ active: true });
    expect(html).toContain('Annotations');
    expect(html).toContain('Click a model surface to add an annotation.');
    expect(html).toContain('Exit annotating');
  });

  it('shows the pick prompt once after a blank click updates the hint', () => {
    const prompt = 'Click a model surface to add an annotation.';
    const html = panel({ active: true, hint: prompt });
    expect(html.split(prompt).length - 1).toBe(1);
    expect(html).toContain('role="status"');
  });

  it('shows the text input for a new draft and for an edit, with the hint', () => {
    const draft = panel({ active: true, draft: { hit: {} as never, text: '草稿' }, hint: '请输入批注文字。' });
    expect(draft).toContain('New annotation');
    expect(draft).toContain('Annotation text');
    expect(draft).toContain('草稿');
    expect(draft).toContain('请输入批注文字。');
    expect(draft).toContain('Save');
    expect(draft).toContain('Cancel');

    const editing = panel({ annotations: [ITEM], editing: { id: 'note-1', text: '改一下' } });
    expect(editing).toContain('Edit annotation');
    expect(editing).toContain('改一下');
  });

  it('lists annotations with edit and delete controls', () => {
    const html = panel({ annotations: [ITEM] });
    expect(html).toContain('检查此孔');
    expect(html).toContain('aria-label="Edit annotation"');
    expect(html).toContain('aria-label="Delete annotation"');
  });

  it('marks notes whose model changed or whose version is pending verification', () => {
    const statuses = new Map<string, 'model-changed' | 'unverified'>([['note-1', 'model-changed']]);
    expect(panel({ annotations: [ITEM], statuses })).toContain('Model changed');
    const pending = new Map<string, 'model-changed' | 'unverified'>([['note-1', 'unverified']]);
    expect(panel({ annotations: [ITEM], statuses: pending })).toContain('Pending model check');
  });

  it('shows the inspection record controls even with no notes and accepts JSON files', () => {
    const html = panel({ onSaveRecord: () => {}, onImportRecord: () => {} });
    expect(html).toContain('data-inspection-record-controls');
    expect(html).toContain('Save inspection record');
    expect(html).toContain('Import inspection record');
    expect(html).toContain('type="file"');
    expect(html).toContain('accept=".json,application/json"');
    expect(html).toContain('data-testid="inspection-record-file"');
  });

  it('offers PNG export before annotation starts and without record controls', () => {
    const html = panel({ onExportPng: async () => {} });
    expect(html.match(/id="export-course-png"/g)).toHaveLength(1);
    expect(html).toContain('>Export PNG</button>');
    expect(html).not.toContain('disabled=""');
    expect(html).not.toContain('data-course-png-status');
    expect(html).not.toContain('data-inspection-record-controls');
  });

  it('keeps PNG export enabled and separate from record messages during verification', () => {
    const busy = panel({
      onSaveRecord: () => {}, onImportRecord: () => {}, recordBusy: true,
      recordMessage: { kind: 'error', text: '模型版本不符' },
      onExportPng: async () => {}, annotations: [ITEM], active: true,
    });
    expect(busy).toMatch(/模型版本不符<\/p><\/div>.*id="export-course-png"/);
    const button = busy.match(/<button[^>]+id="export-course-png"[^>]*>/)?.[0];
    expect(button).toContain('type="button"');
    expect(button).not.toContain('disabled=""');
    expect(busy).toContain('Exit annotating');
    expect(panel({ active: true })).not.toContain('export-course-png');
  });

  it('disables Save while a transaction is busy, keeps Import available to supersede it, and shows messages', () => {
    const busy = panel({
      onSaveRecord: () => {}, onImportRecord: () => {}, recordBusy: true,
      recordMessage: { kind: 'error', text: '模型版本不符' },
    });
    expect(busy.match(/disabled=""/g)?.length).toBe(1);
    expect(busy.match(/<button[^>]*>Save inspection record/)?.[0]).toContain('disabled=""');
    expect(busy.match(/<button[^>]*>Import inspection record/)?.[0]).not.toContain('disabled=""');
    expect(busy).toContain('role="alert"');
    expect(busy).toContain('模型版本不符');
    const status = panel({
      onSaveRecord: () => {}, onImportRecord: () => {},
      recordMessage: { kind: 'success', text: '已导入 2 条批注' },
    });
    expect(status).toContain('role="status"');
    expect(status).toContain('已导入 2 条批注');
  });
});

describe('annotations overlay', () => {
  it('draws the leader line and arrowhead at the anchor and places the label', () => {
    const html = renderToStaticMarkup(createElement(AnnotationsOverlayContent, { snapshot: SNAPSHOT }));
    expect(html).toContain('data-annotations-overlay');
    expect(html).toContain('检查此孔');
    expect(html).toContain('<line');
    expect(html).toContain('<polygon');
    expect(html).toContain('data-annotation-id="note-1"');
    expect(html).toContain('viewBox="0 0 800 600"');
  });

  it('computes an arrowhead whose tip is the anchor and whose base lies toward the label', () => {
    const arrow = annotationArrowPoints(VISIBLE, ANNOTATION_STYLE);
    expect(arrow.line[2]).toBeCloseTo(VISIBLE.anchorCss[0] - Math.cos(Math.atan2(30, -30)) * ANNOTATION_STYLE.arrowLengthPx, 9);
    expect(arrow.head[0]).toBe(VISIBLE.anchorCss[0]);
    expect(arrow.head[1]).toBe(VISIBLE.anchorCss[1]);
    const baseCentreX = (arrow.head[2] + arrow.head[4]) / 2;
    const baseCentreY = (arrow.head[3] + arrow.head[5]) / 2;
    expect(Math.hypot(baseCentreX - VISIBLE.anchorCss[0], baseCentreY - VISIBLE.anchorCss[1])).toBeCloseTo(ANNOTATION_STYLE.arrowLengthPx, 9);
    const degenerate = annotationArrowPoints({ anchorCss: [10, 10], labelCss: [10, 10] }, ANNOTATION_STYLE);
    expect(degenerate.head.every(Number.isFinite)).toBe(true);
  });

  it('renders nothing without a frame or visible annotations', () => {
    expect(renderToStaticMarkup(createElement(AnnotationsOverlayContent, { snapshot: { ...SNAPSHOT, visible: [] } }))).toBe('');
  });

  it('renders tab-expanded snapshot lines so the end of a tabbed label stays visible', () => {
    const labelBox = layoutAnnotationLabel('孔径\t\t\tM8', ANNOTATION_STYLE);
    const visible = { ...VISIBLE, text: '孔径\t\t\tM8', labelBox };
    const html = renderToStaticMarkup(createElement(AnnotationsOverlayContent, {
      snapshot: { ...SNAPSHOT, visible: [visible] },
    }));
    expect(html).toContain(labelBox.lines[0]);
    expect(html).toContain('M8');
    expect(labelBox.lines[0]).not.toContain('\t');
  });
});
