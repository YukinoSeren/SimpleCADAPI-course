const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const holes = require('./holes.cjs');
const probe = require('./probe.cjs');
const png = require('./capture.cjs');

async function calibrate(page, log, shot, hit) {
  const diameter = page.locator('[data-reading=circle_diameter]');
  await diameter.click();
  await page.locator('[data-measure-layer=circle_diameter]').waitFor();
  assert.equal(await diameter.getAttribute('aria-pressed'), 'true');
  assert.equal(await diameter.locator('strong').innerText(), '2.70 mm');
  const reply = await page.evaluate(() => m05.requests[0].server);
  const { value } = log.reading = holes.diameter(reply, hit, 12);
  await page.locator('[data-measure-tolerance]').fill('0.10');
  log.verdicts = [];
  for (const design of ['2.70','2.50']) {
    await page.locator('[data-measure-design]').fill(design);
    const status = page.locator('[data-measure-verdict]');
    const shown = await status.innerText();
    const delta = value - Number(design);
    assert.match(shown, Math.abs(delta) <= .1 ? /合格|Within tolerance/ : /超差|Out of tolerance/);
    assert.match(shown, design === '2.70' ? /\s0(?:\.00)? mm/ : /\+0\.20 mm/);
    log.verdicts.push({ value, design, tolerance: '0.10', delta, shown });
    await shot('05-design-' + design);
  }
}

// Keep an unobstructed screenshot before adding a note, outside the timed
// success/error runs. The axial case ends here without creating a note.
async function recordAnnotationView(page, log, shot) {
  const ann = page.locator('[data-testid="section-toggle-btn"] + button');
  assert.equal(await ann.getAttribute('aria-pressed'), 'true');
  log.annotationMode = await holes.pose(page);
  await shot('07-annotation-mode');
  holes.checkVertexCloud(log.annotationMode, true);
  assert.deepEqual(log.annotationMode.camera, log.fixed.camera);
}

async function annotate(page, right, log, shot) {
  const ann = page.locator('[data-testid="section-toggle-btn"] + button');
  await ann.click();
  await page.waitForFunction(() => window.m05.state().cleanup.status === 'clean');
  log.C = await page.evaluate(() => m05.state().cleanup);
  assert.equal(log.C.session, log.active.cleanup.session);
  assert.equal(await page.evaluate(() => v.annotations.items.length), 0);
  if (log.mode === 'main') await recordAnnotationView(page, log, shot);
  await page.mouse.click(right.clientX, right.clientY);
  const draft = page.locator('#annotation-draft-text');
  await draft.fill('右孔复核 Ø2.70 mm');
  await page.locator('form:has(#annotation-draft-text) [type=submit]').click();
  await page.waitForFunction(() => {
    const s = v.annotationSnapshot(), f = e.presentedFrame, r = v.sectionContours.presentedState;
    return s.visible.length === 1 && s.frame?.frameId === f.frameId && r?.frame.frameId === f.frameId &&
      r.drawn && r.phase === 'ready' && r.state_version === v.sectionContours.state.state_version;
  });
  log.beforeDelivery = await page.evaluate(() => m05.state());
  const s = log.beforeDelivery;
  assert.equal(s.sourceNotes.length, 1);
  assert.equal(s.annotations.length, 1);
  assert.equal(s.annotations[0].node, right.rim.nodeId);
  assert.ok(Math.hypot(...s.annotations[0].point.map((n,i) => n - right.point[i])) < .01);
  assert.equal(s.overlayCount + s.marks.length + s.dimensions.length + s.readings.length, 0);
  assert.equal(s.panel, null);
  assert.ok(!s.selected && !s.retry);
}

async function saveRecord(page, out, log) {
  const [file] = await Promise.all([
    page.waitForEvent('download', { timeout: 120000 }),
    page.getByRole('button', {name:/^(保存检查记录|Save inspection record)$/}).click(),
  ]);
  const dest = path.join(out, 'course.inspection.json');
  await file.saveAs(dest);
  const data = JSON.parse(fs.readFileSync(dest, 'utf8'));
  assert.equal(data.schema, 'sca-inspection-record-1');
  assert.equal(data.model.bindingId, log.C.frame.bindingId);
  assert.match(data.model.modelRevision, /^sha256:[a-f0-9]{64}$/);
  assert.equal(data.annotations.length, 1);
  const a = data.annotations[0];
  assert.equal(a.text, '右孔复核 Ø2.70 mm');
  assert.equal(a.occurrenceKey, log.after[1].rim.occurrenceKey);
  assert.deepEqual(a.localCadPointMm, log.beforeDelivery.annotations[0].point);
  assert.deepEqual(data.camera, log.fixed.camera);
  log.saved = data.model;
}

module.exports = async function joint(page, mode, out, log, save) {
  const shot = async name => {
    console.log(name);
    save();
    await page.screenshot({ path: path.join(out, name + '.png') });
  };
  const state = () => page.evaluate(() => m05.state());
  const right = await holes.prepare(page, log, shot);
  await png.install(page);
  await page.evaluate(probe.installProbe, mode);
  await holes.select(page, right);
  await calibrate(page, log, shot, right.rim);
  if (mode === 'axis') {
    assert.deepEqual((await holes.pose(page)).camera, log.fixed.camera);
    // This additional comparison is outside all acceptance clicks, readings and downloads.
    // Isolate the vertex overlay with the renderer's existing switch. Restore it immediately.
    const clouds = show => page.evaluate(visible => new Promise(resolve => {
      const stop = e.onFramePresented(f => { stop(); resolve(f.frameId); });
      e.setVertexCloudsVisible(visible);
      e.requestFrame();
    }), show);
    const raw = await state();
    log.diagnostic = { excludedFromAcceptance: true };
    try {
      log.diagnostic.off = await clouds(false);
      await shot('diagnostic-vertices-hidden');
    } finally {
      log.diagnostic.on = await clouds(true);
    }
    await shot('diagnostic-vertices-restored');
    assert.deepEqual(await state(), raw);
    await page.evaluate(() => m05.restore());
    await page.locator('[data-testid="section-toggle-btn"] + button').click();
    await page.locator('[data-measure-panel]').waitFor({ state: 'detached' });
    await recordAnnotationView(page, log, shot);
    return;
  }
  log.active = await state();
  assert.equal(log.active.cleanup.status, 'active');
  assert.equal(log.active.dimensions.length, 1);
  await page.locator('#export-course-png').click();
  const status = page.locator('[data-course-png-status][role=alert]');
  await status.waitFor();
  log.rejected = { message: await status.innerText(), captures: await png.count(page), downloads: log.downloads.length };
  assert.match(log.rejected.message, /先退出测量|Exit measurement first/);
  assert.equal(log.rejected.captures + log.rejected.downloads, 0);
  assert.deepEqual(await state(), log.active);
  await shot('06-blocked');
  if (mode !== 'main') {
    await page.locator('[data-measure-clear]').click();
    await page.locator('[data-reading]').first().waitFor({state:'detached'});
    await holes.select(page, right);
    await page.waitForFunction(() => window.m05.held);
    log.pending = await state();
    await shot('07-pending');
  }
  await annotate(page, right, log, shot);
  await shot('08-annotated');
  if (mode !== 'main') {
    await probe.releaseAndPresent(page, log);
    log.afterDelivery = await state();
    assert.deepEqual(log.afterDelivery, log.beforeDelivery);
    await shot('09-presented');
  }
  const r = await png.capture(page, out);
  log.frozen = { id: r.frame.frameId, ms: r.frozenMs, pixels: r.pixels, state: r.state };
  assert.deepEqual(r.state, log.beforeDelivery);
  assert.deepEqual(r.frame.binding, log.fixed.binding);
  assert.equal(r.frame.viewportGeneration, log.C.frame.viewportGeneration);
  if (log.P) assert.ok(r.frame.frameId >= log.P.id && r.frozenMs >= log.P.ms);
  assert.deepEqual(await state(), log.beforeDelivery);
  Object.assign(log, await page.evaluate(() => ({
    events: m05.events, traceRequests: m05.requests, writes: m05.writes, last: m05.frame()
  })));
  save();
  probe.checkTrace({ ...log, requests: log.traceRequests }, mode);
  await page.evaluate(() => m05.restore());
  await shot('10-exported');
  await saveRecord(page, out, log);
  assert.equal(log.downloads.length, 2);
  await shot('11-saved');
};
