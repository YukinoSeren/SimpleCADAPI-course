const assert = require('node:assert/strict');
const {withEditor} = require('./controls-browser.cjs');

// The screenshot and the independent CAD point projection must agree with the actual
// selected entity. A moved endpoint must leave no orange pixels at its former location.
function checkSamples(state, reading, expected, compareCircles = false) {
  assert.equal(state.samples.length, expected.length);
  expected.forEach((index,i) => {
    const {orange,x,y,hits} = state.samples[i];
    if (index === null) {
      assert.equal(orange,0,state.name+' clipped/old '+i);
      assert.ok(!hits.some(hit => reading.entities.some(e =>
        e.occurrence_key === hit.occurrenceKey && e.topology_token === hit.topologyToken)));
      return;
    }
    assert.ok(orange>0,state.name+' visible '+i);
    const entity = reading.entities[index];
    assert.ok(hits.some(hit => entity.occurrence_key === hit.occurrenceKey &&
      entity.topology_token === hit.topologyToken && entity.definition_binding_key === hit.definitionBindingKey &&
      state.binding.bindingId === hit.bindingId),state.name+' missing pick '+i);
    if (compareCircles) {
      const [cx,cy] = state.points[index];
      assert.ok(Math.hypot(x-cx,y-cy) < .1,state.name+' anchor '+i);
    }
  });
}

// Distinct occurrences share a definition and a vertex token, but their display matrices diverge.
async function pair({open, pick, selected, measured, snapshot, step, log}) {
  await open('pair', [18,0,5], 95, [.3,-1,.67]);
  const a = [5,-5,10], b = [35,-5,10];
  await pick(a);
  await selected();
  await pick(b);
  const reading = await measured('vertex_distance',30);
  const [one,two] = reading.entities;
  assert.equal(one.definition_binding_key,two.definition_binding_key);
  assert.equal(one.topology_token,two.topology_token);
  assert.notEqual(one.occurrence_key,two.occurrence_key);
  const initial = await snapshot('01-assembled',reading,true,[a,b]);
  await step(true);
  const moved = await snapshot('02-exploded',reading,false,[a,[55,-5,10],b]);
  assert.match(moved.panel,/装配姿态|assembled position/);
  assert.deepEqual(moved.selected,initial.selected);
  assert.deepEqual(moved.rows,initial.rows);
  assert.ok(Math.abs(moved.poses['node/pair/lid'].display[12]-.05)<1e-8);
  assert.deepEqual(moved.poses['node/pair/base'],initial.poses['node/pair/base']);
  await step(false);
  const reset = await snapshot('03-reset',reading,true,[a,b]);
  assert.deepEqual(reset.poses,initial.poses);
  assert.deepEqual(reset.points,initial.points);
  assert.deepEqual(reset.rows,initial.rows);
  assert.equal(log.requests.length,1);
  checkSamples(initial,reading,[0,1],true);
  checkSamples(moved,reading,[0,1,null]);
  checkSamples(reset,reading,[0,1],true);
}

async function nested({open, pick, selected, measured, snapshot, step}) {
  await open('nested',[18,0,5],95,[.3,-1,.67]);
  const a = [25,-5,10], b = [35,-5,10];
  await pick(a);
  await selected();
  await pick(b);
  const reading = await measured('vertex_distance',10);
  for (const entity of reading.entities) assert.match(entity.occurrence_key,/\/turn\/lid$/);
  const initial = await snapshot('04-nested',reading,true,[a,b]);
  await step(true);
  assert.equal(initial.poses['node/nested/turn/lid'].assembled[2],-1);
  const moved = await snapshot('05-nested-moved',reading,true,[[45,-5,10],[55,-5,10]]);
  assert.notDeepEqual(moved.points,initial.points);
  checkSamples(initial,reading,[0,1],true);
  checkSamples(moved,reading,[0,1],true);
  await step(false);
  const reset = await snapshot('06-nested-reset',reading,true,[a,b]);
  assert.deepEqual(reset.points,initial.points);
  checkSamples(reset,reading,[0,1],true);
}

async function bar({open, pick, measured, snapshot, step, clip, clear, selected, empty}) {
  await open('bar',[4,1.5,2],26,[.42,-1,.68]);
  await pick([8,0,0]);
  await measured('edge_length',10);
  await pick([8,3,4]);
  const d = await measured('minimum_distance',5);
  const initial = await snapshot('07-opposite-edges',d,true,[[8,0,0],[8,3,4]]);
  const anchor = d.anchors[0].assembled_cad_point_mm[0];
  const [x, sign, kept, lost] = anchor < 6 ? [6,1,8,2] : [4,-1,2,8];
  // Both kept/lost segment pairs move, plus two fixed probes between the old and new planes.
  const points = dx => [[kept+dx,0,0],[kept+dx,3,4],[lost+dx,0,0],[lost+dx,3,4],
    [x+1.5,0,0],[x+1.5,3,4]];
  await clip(x,sign);
  const partial = await snapshot('08-partial',d,false,points(0));
  assert.match(partial.panel,/锚点位于裁切侧|anchor is clipped/);
  assert.deepEqual(partial.selected,initial.selected);
  checkSamples(initial,d,[0,1]);
  assert.equal(partial.clip.nodeId,'node/bar/target');
  assert.ok(d.anchors.every(a => sign*(a.assembled_cad_point_mm[0]-x)<0));
  checkSamples(partial,d,[0,1,null,null,...(sign>0 ? [0,1] : [null,null])]);
  await step(true);
  const moved = await snapshot('09-partial-moved',d,false,points(3));
  checkSamples(moved,d,[0,1,null,null,...(sign>0 ? [null,null] : [0,1])]);
  assert.deepEqual(moved.poses['node/bar/reference'],initial.poses['node/bar/reference']);
  assert.deepEqual(moved.clip.localOriginMm,partial.clip.localOriginMm);
  assert.ok(Math.abs(moved.clip.planeWorld.constant-partial.clip.planeWorld.constant + sign*.003)<1e-8);
  await step(false);
  await clip(null);
  const restored = await snapshot('10-unclip',d,true);
  assert.deepEqual(restored.selected,initial.selected);
  assert.deepEqual(restored.points,initial.points);
  await clear();
  await pick([0,0,4]);
  await selected();
  const before = await snapshot('11-vertex');
  assert.match(before.selected[0].entityId,/\/vertex\//);
  assert.equal(before.selected[0].instance,'target');
  await clip(6);
  await empty();
  const gone = await snapshot('12-vertex-clipped');
  assert.equal(gone.overlays,0);
  await pick([-3,0,0]);
  const ref = await measured('edge_length',2);
  const reference = await snapshot('13-reference',ref,true,[[-3,0,0]]);
  assert.equal(reference.selected[0].instance,'reference');
  assert.equal(reference.clip.nodeId,'node/bar/target');
  checkSamples(reference,ref,[0]);
  await clear();
  await pick([8,0,0]);
  const edge = await measured('edge_length',10);
  const segment = await snapshot('14-four-of-ten',edge,false,[[8,0,0],[2,0,0]]);
  checkSamples(segment,edge,[0,null]);
  await clip(11);
  await empty();
  const all = await snapshot('15-all-clipped',null,false,[[8,0,0],[2,0,0]]);
  checkSamples(all,edge,[null,null]);
  await clip(null);
  const end = await snapshot('16-restored-empty');
  for (const state of [gone,all,end]) {
    assert.equal(state.overlays,0);
    assert.deepEqual(state.rows,{});
    assert.deepEqual(state.selected,[]);
  }
}

withEditor(async actions => {
  await pair(actions);
  await nested(actions);
  await bar(actions);
}).catch(error => {console.error(error.stack); process.exitCode = 1;});
