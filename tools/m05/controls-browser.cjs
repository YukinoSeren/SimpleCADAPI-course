// Chrome helpers for the two M-05 controls. Use the running editor, never substitute a measurement.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const panel = '[data-measure-panel]';
const layer = '[data-measure-layer]';
const clear = '[data-measure-clear]';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function withEditor(checks) {
  const [url, out, backend = 'WebGL2'] = process.argv.slice(2);
  const target = url + (backend === 'WebGL2' ? '?webgl' : '');
  fs.mkdirSync(out, {recursive:true});
  const browser = await chromium.launch({channel:'chrome', headless:true});
  const log = {target, backend, browser:browser.version(), steps:[], clicks:[], requests:[], errors:[]};
  const save = () => fs.writeFileSync(path.join(out, 'controls.json'), JSON.stringify(log, null, 2));
  const viewport = {width:1680, height:980};
  let page;
  try {
    page = await browser.newPage({viewport, locale:'zh-CN', recordVideo:{dir:out, size:viewport}});
    page.setDefaultTimeout(18000);
    page.on('pageerror', e => log.errors.push(e.message));
    page.on('response', async response => {
      if (!response.url().endsWith('/api/measure')) return;
      const item = {time:Date.now(), status:response.status(), request:response.request().postDataJSON()};
      log.requests.push(item);
      item.response = await response.json().catch(() => null);
    });
    await page.goto(target, {timeout:60000});
    const script = await page.locator('script[type=module][src]').first().getAttribute('src');
    const resource = new URL(script, target);
    const file = path.resolve(__dirname, '../../src/simplecadapi/editor/webui/assets', path.basename(resource.pathname));
    log.bundle = {script, sha256: hash(await (await page.request.get(resource.href)).body())};
    assert.equal(log.bundle.sha256, hash(fs.readFileSync(file)));
    await checks(makeActions(page, log, out, save));
    assert.deepEqual(log.errors, []);
    log.result = 'PASS';
  } catch (err) {
    log.failure = err.stack;
    if (page) {
      await page.screenshot({path:path.join(out, 'failure.png')}).catch(() => null);
      console.error((await page.locator('body').ariaSnapshot()).slice(-2300));
    }
    throw err;
  } finally {
    save();
    if (page) {
      const video = page.video();
      await page.close();
      fs.renameSync(await video.path(), path.join(out, 'controls.webm'));
    }
    await browser.close();
  }
}

function makeActions(page, log, out, save) {
  const row = id => page.locator('[data-reading="' + id + '"]');
  const nextFrame = () => page.evaluate(() => new Promise(resolve => {
    const e = window.__studioView.engine;
    const off = e.onFramePresented(f => { off(); resolve(f.frameId); });
    e.requestFrame();
  }));

  async function open(name, target, distance, direction) {
    if (name !== 'pair') {
      await page.locator('[data-measure-toggle]').click();
      await page.getByRole('tab', {name:/工作区|Workspace/}).click();
      await page.getByRole('button', {name:new RegExp('^' + name + ' ')}).click();
    }
    await page.waitForFunction(name => {
      const v = window.__studioView, f = v?.engine?.presentedFrame;
      return f?.binding?.bindingStatus === 'ready' && f.binding.bindingId === v.engine.currentBindingId &&
        f.binding.session.notebookKey.endsWith(name + '.py') && v.nodes.length === 2 &&
        f.explode?.settled && f.explode.step === 0 && v.previewState.gate().allowed;
    }, name, {timeout:75000});
    // Notebook activation can publish an additional binding after the preview first becomes interactive.
    await page.waitForTimeout(900);
    const collapse = page.getByRole('button', {name:/收起检查器|Collapse the inspector/});
    if (await collapse.isVisible()) await collapse.click();
    if (name !== 'pair') await page.getByRole('tab', {name:'Notebook'}).click();
    await nextFrame();
    const info = await page.evaluate(({target, distance, direction}) => {
      const v = window.__studioView, e = v.engine;
      const world = ([x,y,z]) => e.camera.position.clone().set(x,y,z).multiplyScalar(.001);
      const offset = direction.map(a => a * distance / Math.hypot(...direction));
      v.setCameraState({ ...v.getCameraState(), target:world(target).toArray(),
        position:world(target.map((a,i) => a + offset[i])).toArray(),
        up:[0,0,1], fov_deg:42, projection:'orthographic' });
      return {backend:e.backend, nodes:v.nodes.map(n => n.node_id)};
    }, {target, distance, direction});
    console.log(name, info);
    assert.equal(info.backend, log.backend);
    await nextFrame();
    await page.locator('[data-measure-toggle]').click();
    await page.locator(panel + ' select').waitFor();
    await page.waitForFunction(() => !!window.__studioView.inspectionTool);
    await nextFrame();
  }

  // Input positions are independently known CAD coordinates in the displayed assembly.
  async function probe(point, click = false) {
    const result = await page.evaluate(([x,y,z]) => {
      const v = window.__studioView, e = v.engine, r = e.domElement.getBoundingClientRect();
      const world = e.camera.position.clone().set(x,z,-y).multiplyScalar(.001).applyMatrix4(e.modelRoot.matrixWorld);
      const p = world.clone().project(e.camera);
      const clientX = r.left + (1+p.x)*r.width/2, clientY = r.top + (1-p.y)*r.height/2;
      const event = new PointerEvent('pointermove', {clientX, clientY});
      return {clientX,clientY,world:world.toArray(),target:document.elementFromPoint(clientX,clientY)?.tagName,
        frame:e.presentedFrame.frameId, binding:e.currentBindingId, candidates:v.pickMeasurementCandidates(event)};
    }, point);
    log.clicks.push({point,click,...result});
    if (click) {
      assert.equal(result.target, 'CANVAS', JSON.stringify(result));
      await page.mouse.click(result.clientX, result.clientY);
      await page.mouse.move(260,36);
    }
    return result;
  }

  async function measured(id, expected) {
    await row(id).waitFor();
    assert.equal(await row(id).locator('strong').innerText(), expected.toFixed(2) + ' mm');
    await row(id).click();
    await page.mouse.move(260,36);
    const {request, response, status} = log.requests.at(-1);
    assert.equal(status, 200);
    assert.equal(request.binding_id, response.binding_id);
    assert.deepEqual(request.entities, response.entities);
    assert.equal(request.request_id, response.request_id);
    const item = response.measurements.find(m => m.id === id);
    assert.ok(Math.abs(item.value - expected) <= .01);
    assert.equal(item.unit, 'mm');
    return {...item, entities:request.entities, bindingId:request.binding_id};
  }

  async function step(move) {
    await page.getByRole('button', {name:move ? /下一步|Next step/ : /复位拆解|Reset explode/}).click();
    await page.waitForFunction(move => {
      const f = window.__studioView.engine.presentedFrame;
      return f.explode?.settled && f.explode.step === Number(move);
    }, move);
  }

  async function clip(x, sign = 1) {
    await page.evaluate(([x, sign]) => {
      const v = window.__studioView;
      if (x === null) return v.clearSectionClip();
      const nodeId = v.nodes.find(n => n.node_id.endsWith('/target')).node_id;
      v.setSectionClip({nodeId, localOriginMm:[x,0,0], localNormal:[sign,0,0]});
    }, [x, sign]);
    await nextFrame();
  }

  async function snapshot(name, reading, visible, samples = []) {
    await page.locator(layer).waitFor({state:visible ? 'visible' : 'detached'});
    await nextFrame();
    await nextFrame();
    const state = await page.evaluate(({panel, layer}) => {
      const v = window.__studioView, e = v.engine, f = e.presentedFrame;
      const surface = e.domElement.getBoundingClientRect();
      return {
        time:Date.now(), backend:f.backend, frameId:f.frameId, sceneGeneration:f.sceneGeneration,
        viewportGeneration:f.viewportGeneration, viewport:f.viewport, camera:v.getCameraState(),
        root:f.root, binding:f.binding, poses:Object.fromEntries(f.poses), poseRevision:f.poseRevision,
        explode:f.explode, clip:v.getSectionClip(), overlays:+document.documentElement.dataset.overlayCount,
        selected:Array.from(document.querySelectorAll(panel+' button[title]:has(span[title])'),
          b => ({entityId:b.title, instance:b.querySelector('span[title]').title})),
        panel:document.querySelector(panel)?.innerText,
        rows:Object.fromEntries(Array.from(document.querySelectorAll('[data-reading]'), r => [r.dataset.reading,r.textContent])),
        layer:document.querySelector(layer)?.dataset.measureLayer??null, label:document.querySelector(layer)?.textContent??null,
        points:Array.from(document.querySelectorAll(layer+' circle'), c =>
          [surface.left + (+c.getAttribute('cx')), surface.top + (+c.getAttribute('cy'))])
      };
    }, {panel, layer});
    const coords = [];
    for (const sample of samples) coords.push(await probe(sample));
    const image = await page.screenshot({path:path.join(out,name+'.png')});
    state.samples = await page.evaluate(async ({png, coords, samples}) => {
      const bitmap = await createImageBitmap(await (await fetch('data:image/png;base64,' + png)).blob());
      const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
      ctx.drawImage(bitmap,0,0);
      return coords.map(({clientX:x, clientY:y}, i) => {
        const buf = ctx.getImageData(Math.round(x)-6, Math.round(y)-6, 13, 13).data;
        let orange = 0;
        for (let j=0; j<buf.length; j+=4) {
          const [r,g,b] = buf.subarray(j,j+3);
          if (r > 140 && r > g+40 && g > b+38) orange++;
        }
        const hits = coords[i].candidates.filter(c => c.hit).map(c => c.hit);
        return {point:samples[i], x, y, orange, hits};
      });
    }, {png:image.toString('base64'), coords, samples});
    log.steps.push({name,...state});
    console.log(name, state.frameId, state.layer, state.overlays, state.samples.map(s=>s.orange));
    save();
    if (reading) {
      assert.equal(state.binding.bindingId, reading.bindingId);
      assert.equal(state.layer, visible ? reading.id : null);
      assert.equal(state.overlays, reading.entities.length);
      assert.deepEqual(state.selected.map(s => s.entityId.split('/').at(-1)), reading.entities.map(e => e.topology_token));
      assert.ok(state.rows[reading.id].includes(reading.value.toFixed(2) + ' mm'));
    }
    return state;
  }
  return {open, probe, measured, step, clip, snapshot, log,
    pick: point => probe(point,true),
    clear: () => page.locator(clear).click(),
    selected: () => page.locator(clear).waitFor(),
    empty: () => page.locator(clear).waitFor({state:'detached'})};
}

module.exports = {withEditor};
