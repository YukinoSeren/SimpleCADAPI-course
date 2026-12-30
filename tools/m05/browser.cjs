// Real Chrome, no replacement editor or model server. Each case starts a fresh browser.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { chromium } = require('playwright');

const [url, out, backend, mode] = process.argv.slice(2);
const log = { backend, mode, errors: [], downloads: [], requests: [], started: new Date().toISOString() };
const save = () => fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(log, null, 2));
const hash = buf => createHash('sha256').update(buf).digest('hex');

async function open(page) {
  page.on('pageerror', err => log.errors.push(err.stack));
  page.on('download', d => log.downloads.push(d.suggestedFilename()));
  page.on('response', async r => {
    const pathname = new URL(r.url()).pathname;
    if (!/\/api\/(measure|section|model\/revision)/.test(pathname)) return;
    const item = { pathname, status: r.status(), when: Date.now(), request: r.request().postDataJSON() };
    log.requests.push(item);
    item.reply = await r.json().catch(() => null);
  });
  const scripts = new Map();
  page.on('response', r => {
    if (r.request().resourceType() === 'script') scripts.set(new URL(r.url()).pathname, r);
  });
  log.url = url + (backend === 'WebGL2' ? '?webgl' : '');
  await page.goto(log.url, { timeout: 120000 });
  const src = await page.locator('script[type=module][src]').first().getAttribute('src');
  const asset = new URL(src, log.url).pathname;
  const file = path.join(__dirname, '../../src/simplecadapi/editor/webui', asset);
  log.bundle = { asset, local: hash(fs.readFileSync(file)), loaded: hash(await scripts.get(asset).body()) };
  assert.equal(log.bundle.local, log.bundle.loaded);
  await page.waitForFunction(() => window.__studioView?.engine.presentedFrame?.binding?.bindingId &&
    window.__studioView.previewState.gate().allowed, null, { timeout: 240000 });
  log.info = await page.evaluate(async () => {
    const v = window.v = window.__studioView, e = window.e = v.engine;
    window.node = key => v.nodes.find(n => n.node_id === key || n.node_id.endsWith('/' + key))?.node_id;
    window.world = (key, [x,y,z]) => e.camera.position.clone().set(x,z,-y)
      .multiplyScalar(.001).applyMatrix4(v.nodeObject(node(key)).matrixWorld);
    window.project = point => {
      const r = e.domElement.getBoundingClientRect(), q = point.clone().project(e.camera);
      return [r.x + (1 + q.x)*r.width/2, r.y + (1 - q.y)*r.height/2];
    };
    const adapter = (await navigator.gpu?.requestAdapter())?.info;
    const gl = e.renderer.backend.gl;
    return { backend: e.backend, vendor: adapter?.vendor, architecture: adapter?.architecture,
      device: gl?.getParameter(gl.getExtension('WEBGL_debug_renderer_info')?.UNMASKED_RENDERER_WEBGL),
      nodes: v.nodes.map(n => n.node_id), canvas: e.domElement.getBoundingClientRect().toJSON(),
      binding: e.presentedFrame.binding, viewport: e.presentedFrame.viewport, dpr: devicePixelRatio };
  });
  assert.equal(log.info.backend, backend);
  console.log('Loaded', log.bundle, log.info);
  save();
}

async function main() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  log.chrome = browser.version();
  log.playwright = require('playwright/package.json').version;
  try {
    const viewport = { width: 1580, height: 935 };
    const ctx = await browser.newContext({ viewport, locale: 'zh-CN', deviceScaleFactor: 1,
      recordVideo: { dir: out, size: { width: 1580, height: 936 } } });
    const page = await ctx.newPage();
    page.setDefaultTimeout(100000);
    const video = page.video();
    try {
      await open(page);
      if (mode === 'cold') {
        const original = path.join(out, '../main/course.inspection.json');
        log.input = hash(fs.readFileSync(original));
        log.cold = await require('./cold.cjs')(page, original, out);
        assert.equal(hash(fs.readFileSync(original)), log.input);
      } else {
        await require('./joint.cjs')(page, mode, out, log, save);
      }
      assert.deepEqual(log.errors, []);
      log.passed = true;
    } catch (err) {
      log.failure = err.stack;
      log.body = await page.locator('body').innerText({ timeout: 3000 }).catch(() => '');
      log.trace = await page.evaluate(() => window.m05 && ({
        events: m05.events, requests: m05.requests, state: m05.state(), writes: m05.writes
      })).catch(() => null);
      await page.screenshot({ path: path.join(out, 'failure.png') }).catch(() => {});
      throw err;
    } finally {
      save();
      await ctx.close();
      fs.renameSync(await video.path(), path.join(out, 'browser.webm'));
    }
  } finally {
    await browser.close();
    save();
  }
}

main().catch(err => { console.error(err); process.exitCode = 1; });
