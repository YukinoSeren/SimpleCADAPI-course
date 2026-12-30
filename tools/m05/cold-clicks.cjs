// No callback is replaced. Chrome logs calls to the real viewport handlers
// with non-pausing conditional breakpoints, independently of notebook writes.
const assert = require('node:assert/strict')

async function observe(cdp, page, writes) {
  await page.evaluate(() => { window.m05Dispatch = [] })
  await cdp.send('Debugger.enable')
  for (const name of ['onPick', 'onClear', 'onSketchPick']) {
    const { result } = await cdp.send('Runtime.evaluate', { expression: 'window.v.' + name })
    assert.equal(result.type, 'function', name)
    const condition = '(window.m05Dispatch.push({name:"' + name +
      '",mode:window.v.selectionMode,time:performance.now(),frame:window.e.presentedFrame.frameId}),false)'
    await cdp.send('Debugger.setBreakpointOnFunctionCall', { objectId: result.objectId, condition })
  }
  cdp.on('Network.webSocketFrameSent', ({ timestamp, response }) => {
    if (response.opcode !== 1 || !response.payloadData.includes('selection.set')) return
    const message = JSON.parse(response.payloadData)
    if (message.type === 'selection.set') writes.push({ timestamp, items: message.items })
  })
  await cdp.send('Network.enable')
}

// Sample only the real drawing surface, avoiding the toolbar, cards and cone of the gizmo.
function target(blank) {
  const r = e.domElement.getBoundingClientRect()
  for (let j = 0; j <= 14; ++j) {
    for (let i = 0; i <= 14; ++i) {
      const clientX = Math.floor(r.x + r.width * (.32 + i * .038))
      const clientY = Math.floor(r.y + r.height * (.14 + j * .049))
      if (document.elementFromPoint(clientX, clientY) !== e.domElement) continue
      const pick = v.pick({ clientX, clientY })
      if (blank ? !pick : pick?.nodeId) return { point: [clientX, clientY], hit: pick?.hit }
    }
  }
  throw Error('No free ' + (blank ? 'background' : 'component') + ' point in viewport')
}

exports.checkClicks = async function checkClicks(page, save, log) {
  // Component picks go directly to the notebook without a pending entity.info lookup.
  await page.keyboard.press('5')
  await page.waitForFunction(() => !v.inspectionTool && v.selectionMode === 'component', null, { timeout: 5000 })
  const piece = await page.evaluate(target, false), blank = await page.evaluate(target, true)
  assert.ok(piece.hit?.occurrenceKey)
  const route = log.routing = { piece, blank, writes: [], events: [] }
  const cdp = await page.context().newCDPSession(page)
  const click = async (name, point, ctrl = false) => {
    const count = route.writes.length
    if (ctrl) await page.keyboard.down('Control')
    try {
      await page.mouse.click(...point)
    } finally {
      if (ctrl) await page.keyboard.up('Control')
    }
    // Let the render and App.tsx's deferred 40 ms selection publication complete.
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
    await page.waitForTimeout(180)
    const calls = await page.evaluate(() => window.m05Dispatch.splice(0))
    const state = await save(name)
    const writes = route.writes.slice(count)
    route.events.push({ name, point, ctrl, calls, writes })
    assert.equal(state.measureElements, 0)
    assert.equal(state.inspectionTool, false)
    assert.deepEqual(state.items, log.shots.edited.items)
    return { calls: calls.map(c => c.name), writes }
  }
  try {
    await observe(cdp, page, route.writes)
    const picked = await click('ordinary', piece.point)
    assert.deepEqual(picked.calls, ['onPick'])
    assert.deepEqual(picked.writes.flatMap(w => w.items.map(i => i.node_id)), [piece.hit.nodeId])
    const cleared = await click('blank', blank.point)
    assert.deepEqual(cleared.calls, ['onClear'])
    assert.deepEqual(cleared.writes.map(w => w.items), [[]])

    // Code mode hides the sketch toolbar (manual-mode.ts), and the assembly
    // has no sketch. Exercise its actual empty sketch branch at the same pixel.
    route.sketchEntry = 'SceneView.setSelectionMode("sketch"), no synthetic sketch or handler'
    await page.evaluate(() => v.setSelectionMode('sketch'))
    for (const ctrl of [false, true]) {
      const sketch = await click(ctrl ? 'sketch-ctrl' : 'sketch', piece.point, ctrl)
      assert.deepEqual(sketch.calls, ['onSketchPick'])
      assert.deepEqual(sketch.writes, [])
    }
  } finally {
    await page.evaluate(() => {
      v.setSelectionMode('component')
      delete window.m05Dispatch
    })
    await cdp.detach()
  }
}
