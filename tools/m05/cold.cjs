// A fresh service and Chrome context are opened by run.py / browser.cjs.
// The only imported file is the original IA-05 download from the main run.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { checkClicks } = require('./cold-clicks.cjs')

function checkRevision({ request, status, reply }, binding, model) {
  const { serverInstanceId, activationEpoch, kernelEpoch, notebookKey } = binding.session
  assert.equal(notebookKey, model.notebook)
  assert.equal(status, 200, JSON.stringify(reply))
  assert.equal(reply.ok, true)
  for (const side of [request, reply]) {
    assert.equal(side.server_instance_id, serverInstanceId)
    assert.equal(side.activation_epoch, activationEpoch)
    assert.equal(side.kernel_epoch, kernelEpoch)
    assert.equal(side.binding_id, binding.bindingId)
  }
  assert.equal(reply.request_id, request.request_id)
  assert.equal(reply.notebook, model.notebook)
  assert.equal(reply.model_revision.status, 'verified')
  assert.equal(reply.model_revision.model_revision, model.modelRevision)
  assert.ok(reply.model_revision.manifest.files.some(f => f.path === model.notebook))
}

async function preflight(page, binding, model, log) {
  const { serverInstanceId, activationEpoch, kernelEpoch } = binding.session
  // The UI verifies on import. First ask the same read-only route independently
  // (request 0) so the file is not selected while the signature is pending.
  const request = {
    server_instance_id: serverInstanceId, activation_epoch: activationEpoch,
    kernel_epoch: kernelEpoch, binding_id: binding.bindingId, request_id: 0,
  }
  for (let attempt = 0; attempt < 60; ++attempt) {
    const result = await page.evaluate(async request => {
      const response = await fetch('/api/model/revision', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request),
      })
      return { request, status: response.status, reply: await response.json(), time: Date.now() }
    }, request)
    log.push(result)
    if (result.status === 409 && result.reply.error_code === 'not_ready') {
      await page.waitForTimeout(500)
      continue
    }
    checkRevision(result, binding, model)
    return
  }
  throw Error('Model revision still not ready: ' + JSON.stringify(log.at(-1)))
}

function checkCamera(actual, expected) {
  for (const key of ['projection', 'width', 'height']) assert.equal(actual[key], expected[key], key)
  for (const key of ['position', 'target', 'up', 'fov_deg']) {
    const a = [actual[key]].flat(), b = [expected[key]].flat()
    assert.equal(a.length, b.length)
    assert.ok(a.every((n, i) => Math.abs(n - b[i]) < 1e-8), 'Camera ' + key + ': ' + a + ' vs ' + b)
  }
}

function checkReset(state) {
  assert.equal(state.gate, true)
  assert.equal(state.frame.explode.step, 0)
  assert.equal(state.frame.explode.settled, true)
  assert.equal(state.frame.poses.length, 2)
  for (const [id, pose] of state.frame.poses) assert.deepEqual(pose.display, pose.assembled, id)
  assert.equal(state.clip, null)
  assert.equal(state.measureElements, 0)
  assert.equal(state.inspectionTool, false)
  assert.equal(state.overlayCount, 0)
}

function checkAnchor(item, saved, state) {
  const body = state.mapping.find(r => r.nodeId.endsWith('/body'))
  assert.equal(item.nodeId, body.nodeId)
  assert.equal(item.occurrenceKey, body.occurrenceKey)
  assert.equal(item.definitionBindingKey, body.definitionBindingKey)
  assert.equal(item.bindingId, state.frame.binding.bindingId)
  for (const key of ['id', 'occurrenceKey', 'entityId', 'topologyToken', 'localCadPointMm'])
    assert.deepEqual(item[key], saved[key], key)
  assert.ok(state.liveEntity && state.liveEntity.entity_id === item.entityId)
  assert.equal(item.entityId.split('/').at(-1), item.topologyToken)
}

// All the fields below are read from one presented frame and its annotation snapshot.
function snapshot() {
  const f = e.presentedFrame, s = v.annotationSnapshot(), a = v.annotations.items[0]
  const g = document.querySelector('g[data-annotation-id]')
  const label = document.querySelector('div[data-annotation-id]')
  let projection = null
  if (a && g && label && s.visible.length === 1) {
    const p = g.querySelector('polygon').points[0]
    const tip = new DOMPoint(p.x, p.y).matrixTransform(g.getScreenCTM())
    const pos = world(a.nodeId, a.localCadPointMm), xy = project(pos)
    projection = {
      id: label.dataset.annotationId, text: label.innerText, tip: [tip.x, tip.y], expected: xy,
      errorPx: Math.hypot(tip.x - xy[0], tip.y - xy[1]),
      errorMm: pos.distanceTo(pos.clone().fromArray(s.visible[0].anchorWorldM)) * 1000,
    }
  }
  return {
    time: Date.now(), frame: { ...f, poses: [...f.poses] }, camera: v.getCameraState(),
    gate: v.previewState.gate().allowed, clip: v.getSectionClip(), inspectionTool: !!v.inspectionTool,
    mapping: v.nodes.map(n => ({ nodeId: n.node_id, ...e.nodeOccurrence(n.node_id) })),
    items: v.annotations.items, liveEntity: a ? v.entityFor(a.nodeId, a.entityId) : null,
    annotations: s, projection,
    measureElements: document.querySelectorAll('[data-measure-panel],[data-reading],[data-measure-layer]').length,
    overlayCount: Number(document.documentElement.dataset.overlayCount),
    message: document.querySelector('[data-inspection-record-controls] p')?.innerText,
  }
}

async function showAnchor(page, restored, save) {
  if (restored.annotations.hidden.length) {
    assert.equal(restored.annotations.hidden[0].reason, 'occluded')
    // Look into the countersunk hole from the side opposite the marked rim.
    const [x, , z] = restored.items[0].localCadPointMm
    const scale = .016 / Math.hypot(x - 12, z)
    await page.evaluate(position => {
      v.setCameraState({
        position, target: [.012, .0025, 0], up: [0, 0, 1], fov_deg: 36, projection: 'perspective',
      })
    }, [.012 - scale * (x - 12), -.080, -scale * z])
    await page.waitForFunction(prev => e.presentedFrame.frameId > prev &&
      v.annotationSnapshot().frame?.frameId === e.presentedFrame.frameId, restored.frame.frameId)
    const tilted = await save('tilted')
    checkReset(tilted)
    // A point on the joint face might still be behind the shell at every angle.
    if (tilted.annotations.hidden.length) {
      assert.equal(tilted.annotations.hidden[0].reason, 'occluded')
      await page.locator('section[role=toolbar] button').nth(2).click()
      await page.waitForFunction(() => e.presentedFrame.explode.step === 1 && e.presentedFrame.explode.settled)
    }
  }
  await page.waitForFunction(() => {
    const s = v.annotationSnapshot()
    return s.frame?.frameId === e.presentedFrame.frameId && s.visible.length === 1 &&
      document.querySelectorAll('div[data-annotation-id]').length === 1
  })
}

module.exports = async function cold(page, jsonPath, out) {
  const raw = fs.readFileSync(jsonPath, 'utf8'), saved = JSON.parse(raw)
  const log = { input: path.basename(jsonPath), model: saved.model, preflight: [], shots: {} }
  const save = async tag => {
    const state = log.shots[tag] = await page.evaluate(snapshot)
    await page.screenshot({ path: path.join(out, 'cold-' + tag + '.png') })
    return state
  }
  try {
    assert.equal(saved.schema, 'sca-inspection-record-1')
    assert.match(saved.model.modelRevision, /^sha256:[0-9a-f]{64}$/)
    assert.equal(saved.annotations.length, 1)
    const note = saved.annotations[0]
    const [x, y, z] = note.localCadPointMm
    log.rimErrorMm = Math.hypot(y - 2.5, Math.hypot(x - 12, z) - 1.35)
    assert.ok(log.rimErrorMm < .05, 'Saved anchor is not on the right rim')
    await page.waitForFunction(() => {
      const gate = v.previewState.gate(), f = e.presentedFrame
      return gate.allowed && gate.state.bindingId === f.binding?.bindingId &&
        f.binding.bindingId === e.currentBindingId && f.binding.bindingStatus === 'ready' &&
        f.explode?.settled && node('body') && node('shell') && v.nodes.every(n => {
          const o = e.nodeOccurrence(n.node_id)
          return o?.definitionBindingKey && o.occurrenceKey && v.nodeIdForOccurrence(o.occurrenceKey) === n.node_id
        })
    })
    const empty = await save('open')
    checkReset(empty)
    assert.deepEqual(empty.items, [])
    const binding = empty.frame.binding
    assert.notEqual(binding.bindingId, saved.model.bindingId)
    assert.ok(!saved.model.bindingId.startsWith(binding.session.serverInstanceId + ':'))
    await preflight(page, binding, saved.model, log.preflight)
    assert.equal(await page.evaluate(() => e.currentBindingId), binding.bindingId)
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByRole('button', { name: /^(导入检查记录|Import inspection record)$/ }).click(),
    ])
    log.chosenAt = Date.now()
    const [response] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/api/model/revision', { timeout: 165000 }),
      chooser.setFiles(path.resolve(jsonPath)),
    ])
    log.import = { request: response.request().postDataJSON(), reply: await response.json(), status: response.status() }
    checkRevision(log.import, binding, saved.model)
    assert.deepEqual(log.import.reply.model_revision.manifest, log.preflight.at(-1).reply.model_revision.manifest)
    await page.waitForFunction(() => {
      const failure = document.querySelector('[data-inspection-record-controls] [role=alert]')
      if (failure) throw Error(failure.innerText)
      const s = v.annotationSnapshot()
      return v.annotations.items.length === 1 && s.frame?.frameId === e.presentedFrame.frameId &&
        s.visible.length + s.hidden.length === 1 &&
        /已导入 1 条批注|Imported 1 annotation/.test(document.querySelector('[data-inspection-record-controls] p')?.innerText)
    })
    const restored = await save('import')
    checkReset(restored)
    assert.deepEqual(restored.frame.binding, binding)
    checkCamera(restored.camera, saved.camera)
    const item = restored.items[0]
    checkAnchor(item, note, restored)
    assert.equal(item.modelRevision, saved.model.modelRevision)
    assert.equal(item.text, note.text)
    assert.deepEqual(item.label_offset_local_mm, note.label_offset_local_mm)
    await showAnchor(page, restored, save)
    const shown = await save('anchor')
    checkAnchor(shown.items[0], note, shown)
    assert.equal(shown.projection.id, note.id)
    assert.ok(shown.projection.errorPx < 1 && shown.projection.errorMm < .001)

    await page.locator('section:has([data-inspection-record-controls]) li button').first().click()
    const edit = page.locator('#annotation-edit-text')
    assert.equal(await edit.inputValue(), note.text)
    const editedText = note.text + ' · 已复查'
    await edit.fill(editedText)
    await page.locator('form:has(#annotation-edit-text) [type=submit]').click()
    await page.waitForFunction(text => v.annotations.items[0]?.text === text &&
      v.annotationSnapshot().visible[0]?.text === text && !v.inspectionTool &&
      !document.querySelector('#annotation-edit-text'), editedText)
    const edited = await save('edited')
    assert.equal(edited.items.length, 1)
    checkAnchor(edited.items[0], note, edited)
    assert.equal(edited.projection.id, note.id)
    assert.ok(edited.projection.errorPx < 1 && edited.projection.errorMm < .001)
    await checkClicks(page, save, log)
    assert.equal(fs.readFileSync(jsonPath, 'utf8'), raw)
    log.passed = true
    return log
  } catch (err) {
    log.failure = String(err.stack)
    await save('failed').catch(() => {})
    throw err
  } finally {
    fs.writeFileSync(path.join(out, 'cold-check.json'), JSON.stringify(log, null, 2))
  }
}
