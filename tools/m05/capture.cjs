// Observe IA-06's actual source argument and readback. No calls to the exporter,
// synthetic downloads, writes to model state, or drawing on its output canvas.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const auditPixels = require('./capture-pixels.cjs');

function observe() {
  const view = window.__studioView;
  const engine = view.engine;
  if (window.m05Png) throw Error('Duplicate PNG observer');
  const trace = window.m05Png = { clicks: [], captures: 0, transfers: 0, actions: [] };

  document.addEventListener('click', event => {
    if (!event.target.closest?.('#export-course-png')) return;
    const frame = engine.presentedFrame;
    trace.clicks.push({
      ms: performance.now(), frameId: frame.frameId, binding: frame.binding.bindingId,
      viewportGeneration: frame.viewportGeneration, camera: frame.camera, pose: frame.poseRevision,
      cleanup: JSON.parse(engine.domElement.dataset.measurementCleanup),
      section: view.sectionContours.presentedState, captures: trace.captures, transfers: trace.transfers,
    });
  }, true);

  const capture = engine.captureCourseBase;
  const read = engine.renderer.readRenderTargetPixelsAsync;
  let submitting = false;
  engine.renderer.readRenderTargetPixelsAsync = function (...args) {
    if (submitting) trace.transfers++;
    return read.apply(this, args);
  };
  engine.captureCourseBase = function (frame) {
    trace.captures++;
    // Clone at the exact synchronous entry, before drawBase and before the first await.
    const tips = [...document.querySelectorAll('[data-annotations-overlay] polygon')].map(el => {
      const pt = el.points[0];
      const tip = new DOMPoint(pt.x, pt.y).matrixTransform(el.getScreenCTM());
      return [tip.x, tip.y];
    });
    Object.assign(trace, {
      frozenMs: performance.now(), currentFrame: frame === engine.presentedFrame,
      frame: { ...frame, poses: [...frame.poses] },
      state: structuredClone(window.m05.state()),
      annotations: view.annotationSnapshot(), tips,
      clip: view.getSectionClip(), presented: view.sectionContours.presentedState,
      contours: view.sectionContours.state.contours, version: view.sectionContours.state.state_version,
      cleanup: JSON.parse(engine.domElement.dataset.measurementCleanup),
      overlays: engine.modelRoot.getObjectsByProperty('name', 'entity-overlay').length,
      marks: view.marks.length,
      measurementNodes: document.querySelectorAll(
        '[data-measure-layer], [data-reading], [data-measure-panel], [data-measure-verdict]'
      ).length,
    });
    let result;
    submitting = true;
    try {
      result = capture.call(this, frame);
    } finally {
      submitting = false;
    }
    // Register before the exporter's then() so the base copy predates composition.
    // Keep the original promise, source identity, returned canvas and drawing calls.
    result.then(({ source, canvas }) => {
      trace.sameSource = source === frame;
      trace.sourceId = source.frameId;
      trace.base = canvas.toDataURL('image/png').split(',')[1];
      const ctx = canvas.getContext('2d');
      for (const method of ['fillText', 'stroke', 'fill']) {
        const original = ctx[method];
        ctx[method] = function (...args) {
          trace.actions.push([method, ...args]);
          return original.apply(this, args);
        };
      }
    }).catch(err => { trace.error = String(err); });
    return result;
  };
}

function verify(record) {
  const { frame, cleanup, annotations, clip, presented, actions, clicks } = record;
  const click = clicks.at(-1);
  assert.equal(record.captures, 1);
  assert.equal(record.transfers, 1);
  assert.ok(record.currentFrame && record.sameSource);
  assert.equal(record.sourceId, frame.frameId);
  assert.equal(click.captures, 0);
  assert.equal(click.transfers, 0);
  assert.ok(click.ms <= record.frozenMs && click.frameId < frame.frameId);
  assert.equal(click.viewportGeneration, frame.viewportGeneration);
  assert.equal(click.binding, frame.binding.bindingId);
  assert.equal(click.pose, frame.poseRevision);
  for (const key of ['position', 'target', 'up', 'projectionMatrix', 'viewMatrix']) {
    assert.ok(click.camera[key].every((n, i) => Math.abs(n - frame.camera[key][i]) < 1e-10), key);
  }
  assert.equal(frame.explode.step, 1);
  assert.ok(frame.explode.settled);
  assert.equal(cleanup.status, 'clean');
  assert.deepEqual(click.cleanup, cleanup);
  assert.equal(cleanup.frame.bindingId, frame.binding.bindingId);
  assert.equal(cleanup.frame.viewportGeneration, frame.viewportGeneration);
  assert.ok(cleanup.frame.frameId <= click.frameId);
  assert.equal(record.measurementNodes + record.marks + record.overlays, 0);
  assert.equal(clip.localOriginMm[0], 0);
  assert.deepEqual(clip.localNormal, [1, 0, 0]);
  assert.ok(clip.nodeId.endsWith('/body') && presented.nodeId === clip.nodeId);
  assert.ok(presented.drawn && presented.source === 'formal' && presented.phase === 'ready');
  assert.equal(presented.state_version, record.version);
  assert.equal(click.section.state_version, record.version);
  assert.equal(presented.closed_contour_count, 1);
  assert.equal(presented.frame.frameId, frame.frameId);
  assert.equal(presented.frame.bindingId, frame.binding.bindingId);
  assert.equal(presented.frame.viewportGeneration, frame.viewportGeneration);
  assert.deepEqual(annotations.frame, presented.frame);
  assert.equal(annotations.visible.length, 1);
  assert.equal(record.tips.length, 1);
  const note = annotations.visible[0];
  assert.equal(note.nodeId, clip.nodeId);
  assert.equal(note.occurrenceKey, presented.occurrence_key);
  assert.deepEqual(actions.filter(([k]) => k === 'fillText').map(a => a[1]), note.labelBox.lines);
  for (const method of ['fill', 'stroke']) {
    assert.equal(actions.filter(([k]) => k === method).length, 2);
  }
}

async function capture(page, out) {
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 40000 }),
    page.locator('#export-course-png').click(),
  ]);
  await download.saveAs(path.join(out, 'course.png'));
  const { base, ...record } = await page.evaluate(() => window.m05Png);
  const log = path.join(out, 'course-capture.json');
  record.download = download.suggestedFilename();
  fs.writeFileSync(log, JSON.stringify(record, null, 2));
  assert.ok(base, record.error || 'Missing unannotated readback');
  fs.writeFileSync(path.join(out, 'course-base.png'), Buffer.from(base, 'base64'));
  verify(record);
  record.pixels = auditPixels(out, record);
  fs.writeFileSync(log, JSON.stringify(record, null, 2));
  return record;
}

module.exports = {
  install: page => page.evaluate(observe),
  count: page => page.evaluate(() => window.m05Png.captures),
  capture,
};
