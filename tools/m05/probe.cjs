// Browser-only observations and fault injection for M-05, adapted from the IA-06 review harness.
// No API is patched in the application bundle. Each probe is restored in finally.
const assert = require('node:assert/strict');

function installProbe(mode) {
  const view = window.__studioView, engine = view.engine;
  const toggle = document.querySelector('[data-measure-toggle]');
  // Observe the actual session's returned promise, rather than assuming that
  // network delivery, a timer tick or an idle viewport means B has settled.
  const key = Object.keys(toggle).find(k => k.startsWith('__reactFiber$'));
  let session;
  for (let f = toggle[key]; f && !session; f = f.return) {
    for (let h = f.memoizedState; h; h = h.next) {
      const ref = h.memoizedState?.current;
      if (ref?.run && ref?.query && ref?.setSelection && ref?.preview && ref?.view === view) {
        session = ref;
        break;
      }
    }
  }
  if (!session) throw Error('Cannot observe active MeasureSession');
  const original = {
    fetch: window.fetch, send: WebSocket.prototype.send, run: session.run, publish: session.publish,
    query: session.query, mark: view.addMark,
  };
  const cleanup = () => JSON.parse(engine.domElement.dataset.measurementCleanup);
  const frame = () => {
    const f = engine.presentedFrame, section = view.sectionContours.presentedState;
    return { id: f.frameId, generation: f.viewportGeneration, binding: f.binding, pose: f.poseRevision,
      section: section?.state_version, sectionFrame: section?.frame.frameId,
      annotationFrame: view.annotationSnapshot().frame?.frameId };
  };
  const state = () => ({
    cleanup: cleanup(), marks: view.marks.map(x => x.key),
    overlayCount: engine.modelRoot.getObjectsByProperty('name', 'entity-overlay').length,
    active: toggle.ariaPressed,
    panel: document.querySelector('[data-measure-panel]')?.innerText ?? null,
    verdict: document.querySelector('[data-measure-verdict]')?.innerText ?? null,
    readings: [...document.querySelectorAll('[data-reading]')].map(n => [n.dataset.reading, n.innerText, n.ariaPressed]),
    dimensions: [...document.querySelectorAll('[data-measure-layer]')].map(n => [n.dataset.measureLayer, n.textContent]),
    retry: !!document.querySelector('[data-measure-retry]'), selected: !!document.querySelector('[data-measure-clear]'),
    annotations: view.annotationSnapshot().visible.map(a => ({ id: a.id, node: a.nodeId, text: a.text, point: a.localCadPointMm })),
    sourceNotes: view.annotations.items.map(a => [a.id, a.text]),
    selectionMode: view.selectionMode,
  });
  const events = [], requests = [], writes = [];
  const probe = window.m05 = { events, requests, writes, state, frame, mode };
  const unsubscribe = engine.onFramePresented(() => {
    if (probe.observe) event('presented', { frame: frame() });
  });
  const event = (type, info = {}) => events.push({ type, ms: performance.now(), ...info });
  let issued = session.issued;
  Object.defineProperty(session, 'issued', {
    configurable: true, enumerable: true,
    get() {
      if (probe.delivered && !probe.done) event('identity-read', { activeId: issued?.request_id ?? null });
      return issued;
    },
    set(next) { issued = next; event('owner-change', { id: next?.request_id ?? null }); },
  });
  session.run = function (...args) {
    const pending = original.run.apply(this, args);
    const id = issued.request_id;
    pending.then(() => {
      event('run-complete', { id, frame: frame() });
      if (id === probe.held) probe.done = true;
    });
    return pending;
  };
  session.publish = function (next) {
    event('publish', { status: next.status });
    if (probe.observe) writes.push(['publish', next]);
    return original.publish.call(this, next);
  };
  session.query = async function (...args) {
    const reply = await original.query.apply(this, args);
    event('validated-reply', { id: reply.request_id, ok: reply.ok });
    if (probe.held === reply.request_id) probe.delivered = true;
    return reply;
  };
  view.addMark = function (...args) {
    if (probe.observe) writes.push(['highlight', args]);
    return original.mark.apply(this, args);
  };
  WebSocket.prototype.send = function (payload) {
    if (typeof payload === 'string' && payload.includes('selection.set')) {
      event('selection.set', { payload });
      if (probe.observe) writes.push(['selection', payload]);
    }
    return original.send.call(this, payload);
  };
  window.fetch = async function (input, init) {
    if (input !== '/api/measure') return original.fetch.call(this, input, init);
    const request = JSON.parse(init.body), id = request.request_id;
    const row = { startedMs: performance.now(), section: view.getSectionClip(), frame: frame(), request, session: cleanup().session, round: requests.length + 1 };
    requests.push(row);
    event('request', { id, round: row.round });
    const response = await original.fetch.call(this, input, init);
    row.httpStatus = response.status;
    row.server = await response.clone().json();
    row.receivedMs = performance.now();
    if (row.round === 1 || mode === 'main') return response;
    // Fully read B before switching tools. Re-creating the response here
    // prevents Chrome's AbortSignal from swallowing it before the client sees it.
    const body = await response.json();
    const error = { ...request, ok: false, error_code: 'transport_error', message: 'M-05 delayed error' };
    row.delivered = mode === 'success' ? body : error;
    row.injectedError = mode === 'error';
    init.signal.addEventListener('abort', () => event('abort', { id }), { once: true });
    event('hold', { id });
    probe.held = id;
    await new Promise(resolve => { probe.release = resolve; });
    event('deliver', { id, ok: row.delivered.ok, aborted: init.signal.aborted });
    return Response.json(row.delivered, { status: row.injectedError ? 500 : response.status });
  };
  const observer = new MutationObserver(records => {
    if (!probe.observe) return;
    for (const record of records) {
      const nodes = [record.target, ...record.addedNodes, ...record.removedNodes];
      const targeted = nodes.some(n => (n.nodeType === 1 ? n : n.parentElement)?.closest(
        '[data-measure-panel],[data-measure-layer],[data-measure-retry],[data-reading],[data-measurement-cleanup],[data-measure-verdict],[data-annotation-id]'));
      if (targeted) writes.push(['mutation', record.type, record.attributeName]);
    }
  });
  observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['data-measurement-cleanup'] });
  probe.restore = () => {
    unsubscribe();
    observer.disconnect();
    probe.release?.();
    window.fetch = original.fetch;
    WebSocket.prototype.send = original.send;
    view.addMark = original.mark;
    session.run = original.run;
    session.publish = original.publish;
    session.query = original.query;
    Object.defineProperty(session, 'issued', { value: issued, writable: true, enumerable: true, configurable: true });
    delete window.m05;
  };
}


// Wait through rendering and a subsequent task before explicitly requesting P.
async function releaseAndPresent(page, run) {
  run.preDelivery = await page.evaluate(() => {
    window.m05.observe = true;
    const f = m05.frame();
    m05.release();
    return f;
  });
  await page.waitForFunction(() => window.m05.done);
  run.P = await page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0))));
    m05.events.push({ type: 'settled', ms: performance.now(), frame: m05.frame() });
    return new Promise(resolve => {
      const stop = e.onFramePresented(() => {
        stop();
        resolve({ ...m05.frame(), ms: performance.now() });
      });
      e.requestFrame();
    });
  });
  const p = run.P;
  assert.ok(p.id > run.C.frame.frameId && p.id > run.preDelivery.id);
  assert.equal(p.binding.bindingId, run.C.frame.bindingId);
  assert.equal(p.generation, run.C.frame.viewportGeneration);
  assert.equal(p.sectionFrame, p.id);
  assert.equal(p.annotationFrame, p.id);
}

function checkTrace(run, mode) {
  const { requests, events, writes } = run;
  const [a,b] = requests;
  assert.deepEqual(writes, []);
  assert.ok(!events.some(x => x.type === 'selection.set'));
  assert.equal(a.request.binding_id, run.C.frame.bindingId);
  assert.equal(requests.length, mode === 'main' ? 1 : 2);
  if (!b) return;
  assert.equal(a.session, b.session);
  assert.deepEqual(a.section, b.section);
  assert.equal(a.frame.section, b.frame.section);
  assert.ok(a.request.request_id < b.request.request_id);
  assert.deepEqual({ ...a.request, request_id: b.request.request_id }, b.request);
  assert.deepEqual(a.server.measurements, b.server.measurements);
  assert.equal(b.httpStatus, 200);
  const start = events.findIndex(x => x.type === 'run-complete' && x.id === a.request.request_id);
  const hold = events.findIndex(x => x.type === 'hold');
  const aborted = events.findIndex(x => x.type === 'abort');
  const delivered = events.findIndex(x => x.type === 'deliver' && x.aborted && x.ok === (mode === 'success'));
  const validated = events.findIndex(x => x.type === 'validated-reply' && x.id === b.request.request_id && x.ok === (mode === 'success'));
  const stale = events.findIndex(x => x.type === 'identity-read' && x.activeId === null);
  const complete = events.findIndex(x => x.type === 'run-complete' && x.id === b.request.request_id);
  const settled = events.findIndex(x => x.type === 'settled');
  assert.ok(start >= 0 && start < hold && hold < aborted && aborted < delivered &&
    delivered < validated && validated < stale && stale < complete && complete < settled, JSON.stringify(events));
  assert.ok(run.P.id > events[settled].frame.id && run.P.ms >= events[settled].ms);
}
module.exports = { installProbe, releaseAndPresent, checkTrace };
