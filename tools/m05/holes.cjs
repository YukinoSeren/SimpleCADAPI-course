const assert = require('node:assert/strict');

async function pose(page) {
  return page.evaluate(() => {
    const f = e.presentedFrame;
    const sprites = [];
    v.nodeObject(node('body')).traverse(obj => {
      if (obj.isSprite) sprites.push({ name: obj.name, visible: obj.visible, count: obj.count,
        type: obj.material.type, attenuation: obj.material.sizeAttenuation, size: obj.material.sizeNode?.value,
        position: !!obj.material.positionNode, clipped: !!obj.material.userData.sectionCloned });
    });
    return { sprites, frameId: f.frameId, binding: f.binding, poseRevision: f.poseRevision,
      generation: f.viewportGeneration, camera: v.getCameraState(), explode: f.explode,
      poses: [...f.poses], clip: v.getSectionClip(), revision: v.sectionContours.presentedState?.state_version };
  });
}

// A clipped point sprite with size attenuation can hide the entire hole while
// picking and the exported PNG still succeed. Inspect the actual body material.
function checkVertexCloud(pose, clipped) {
  const points = pose.sprites.filter(s => s.type === 'PointsNodeMaterial' && s.visible);
  assert.ok(points.length, 'Visible body vertex cloud missing');
  for (const point of points) {
    assert.ok(point.position && point.count > 0, 'Empty vertex cloud');
    assert.equal(point.clipped, clipped, 'Unexpected vertex material ownership');
    assert.equal(point.attenuation, false, 'Vertex sizeAttenuation must stay false');
  }
}

async function step(page, command, target) {
  await page.locator('section[role=toolbar] button').nth({ reset: 0, prev: 1, next: 2 }[command]).click();
  await page.waitForFunction(n => e.presentedFrame.explode?.settled && e.presentedFrame.explode.step === n, target);
  return pose(page);
}

// The seam intersects the rim. Sample a second point on the same circle.
async function locate(page, x) {
  return page.evaluate(x => {
    function candidates(point) {
      const [clientX, clientY] = project(world('body', point));
      const rows = v.pickMeasurementCandidates({ clientX, clientY })
        .filter(h => h.kind === 'edge' && h.nodeId === node('body'))
        .sort((a,b) => a.screenDistance - b.screenDistance || a.depth - b.depth);
      const byId = new Map();
      for (const row of rows) if (!byId.has(row.entityId)) byId.set(row.entityId, row);
      const hits = [...byId.values()];
      return { point, clientX, clientY, hits, canvas: document.elementFromPoint(clientX,clientY) === e.domElement };
    }
    const p = candidates([x,2.5,1.35]);
    p.side = candidates([x + 1.35,2.5,0]);
    // The blind bottom projects onto the same pixels in the axial view.
    // Check local depth at both samples before choosing an item in the UI.
    const mouth = h => Math.abs(h.hit?.localCadPointMm?.[1] - 2.5) < .01;
    const rims = p.hits.filter(h => mouth(h) &&
      p.side.hits.some(s => mouth(s) && s.entityId === h.entityId));
    if (rims.length > 1) throw Error('Ambiguous mouth candidates for ' + x);
    p.rim = rims[0]?.hit;
    return p;
  }, x);
}

async function select(page, p) {
  assert.ok(p.canvas && p.rim, JSON.stringify(p).slice(0,500));
  await page.locator('[data-measure-panel] select').selectOption('edge');
  await page.mouse.click(p.clientX, p.clientY);
  const clear = page.locator('[data-measure-clear]');
  const choice = page.locator('[data-measure-panel] button[title="' + p.rim.entityId + '"]');
  await clear.or(choice).first().waitFor();
  if (!await clear.count()) await choice.click();
  await clear.waitFor();
}

function diameter(reply, hit, x) {
  assert.equal(reply.ok, true);
  assert.equal(reply.binding_id, hit.bindingId);
  assert.deepEqual(reply.entities, [{ occurrence_key: hit.occurrenceKey,
    definition_binding_key: hit.definitionBindingKey, topology_token: hit.topologyToken, kind: 'edge' }]);
  const reading = reply.measurements.find(m => m.id === 'circle_diameter');
  assert.equal(reading.unit, 'mm');
  assert.equal(reading.status, 'ready');
  assert.ok(reading.anchors.some(a => a.occurrence_key === hit.occurrenceKey &&
    Math.hypot(...a.assembled_cad_point_mm.map((n,i) => n - [x,2.5,0][i])) < .001));
  assert.ok(Math.abs(reading.value - 2.70) <= .01);
  return reading;
}

async function prepare(page, log, shot) {
  const toggle = page.locator('[data-measure-toggle]');
  const ui = name => page.getByTestId('section-' + name);
  await page.waitForFunction(() => e.presentedFrame.explode?.settled);
  log.initial = await pose(page);
  assert.equal(log.initial.explode.step, 0);
  log.steps = [];
  if (log.mode === 'main') {
    for (const cmd of ['prev','reset','reset']) {
      log.steps.push(await step(page, 'next', 1));
      const back = await step(page, cmd, 0);
      log.steps.push(back);
      assert.deepEqual(back.poses, log.initial.poses);
    }
  }
  log.opened = await step(page, 'next', 1);
  await shot('01-opened');
  // Look from the -Y side, elevated above the shell translated 45 mm toward the viewer.
  // An independent axial run puts the lens between the shell and the body.
  const axial = log.mode === 'axis';
  const position = axial ? [0,-.029,.004] : [0,-.098,.048];
  await page.evaluate(camera => v.setCameraState(camera), { position, target: [0,.0025,axial ? .004 : 0],
    up: [0,0,1], projection: axial ? 'orthographic' : 'perspective', fov_deg: axial ? 78 : 36 });
  await page.waitForFunction(y => Math.abs(v.getCameraState().position[1] - y) < 1e-6, position[1]);
  await toggle.click();
  await page.locator('[data-measure-panel] select').waitFor();
  log.fixed = await pose(page);
  checkVertexCloud(log.fixed, false);
  log.before = [];
  for (const x of [-12,12]) {
    const p = await locate(page, x);
    log.before.push(p);
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/api/measure')),
      select(page, p),
    ]);
    p.reading = diameter(await response.json(), p.rim, x);
    await page.locator('[data-reading=circle_diameter]').click();
    await page.locator('[data-measure-layer=circle_diameter]').waitFor();
    await shot(x < 0 ? '02-left' : '03-right');
    await page.locator('[data-measure-clear]').click();
    await page.locator('[data-reading]').first().waitFor({state:'detached'});
  }
  await toggle.click();
  await ui('toggle-btn').click();
  await ui('target-select').selectOption(await page.evaluate(() => node('body')));
  await ui('axis-x').click();
  await ui('offset-input').fill('0');
  await ui('offset-input').press('Enter');
  if (await ui('hide-frame-btn').getAttribute('aria-pressed') === 'false') await ui('hide-frame-btn').click();
  await page.waitForFunction(() => {
    const r = v.sectionContours.presentedState, c = v.getSectionClip();
    return r?.drawn && r.phase === 'ready' && r.source === 'formal' && r.nodeId === node('body') &&
      r.state_version === v.sectionContours.state.state_version && c.localOriginMm[0] === 0 && c.localNormal[0] === 1;
  });
  await toggle.click();
  await page.locator('[data-measure-panel] select').selectOption('edge');
  log.cut = await pose(page);
  assert.deepEqual(log.cut.camera, log.fixed.camera);
  assert.deepEqual(log.cut.binding, log.fixed.binding);
  log.after = await Promise.all([-12,12].map(x => locate(page,x)));
  const [left,right] = log.after;
  assert.ok(left.canvas && !left.hits.length && !left.side.hits.length);
  // After mesh refinement a grazing side probe may miss. The primary point must still
  // return the same already measured mouth on the same live binding, never the bottom.
  const verified = log.before[1].rim;
  if (!right.rim) {
    const match = right.hits.find(({hit}) => hit?.bindingId === verified.bindingId &&
      hit.occurrenceKey === verified.occurrenceKey && hit.definitionBindingKey === verified.definitionBindingKey &&
      hit.entityId === verified.entityId && hit.topologyToken === verified.topologyToken &&
      Math.hypot(...hit.localCadPointMm.map((v,i) => v - right.point[i])) < .01);
    assert.ok(match, 'Verified right mouth missing at the primary reference point');
    right.rim = match.hit;
    right.confirmedBy = 'primary reference and pre-cut measured topology';
  }
  assert.equal(right.rim.entityId, log.before[1].rim.entityId);
  assert.equal(right.rim.definitionBindingKey, log.before[1].rim.definitionBindingKey);
  assert.equal(right.rim.occurrenceKey, log.before[1].rim.occurrenceKey);
  await page.mouse.click(left.clientX, left.clientY);
  await shot('04-cut-left');
  checkVertexCloud(log.cut, true);
  assert.equal(await page.locator('[data-measure-clear]').count(), 0);
  return right;
}

module.exports = { prepare, select, diameter, pose, checkVertexCloud };
