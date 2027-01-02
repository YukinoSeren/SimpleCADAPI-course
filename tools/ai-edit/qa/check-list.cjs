'use strict';
// Run through the isolated QA runner with the loopback-only browser guard.
// Pass PORT webgpu [negative]. Negative uses its own browser context and never writes.
// No generated suggestions or route responses here. Delayed responses are genuine
// offline fixture replies held until the user has cancelled the request.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright');
const sha=b=>require('node:crypto').createHash('sha256').update(b).digest('hex');
const W=fs.realpathSync(process.cwd()).replaceAll('\\','/');
assert.equal(fs.readFileSync(W+'/qa-only.txt','utf8'),W);
assert.deepEqual(JSON.parse(fs.readFileSync(W+'/assistant-policy.json')),{version:1,grants:[]});
assert.ok(require.cache[require.resolve(W+'/drivers/ui.cjs')],'Start with -r ./drivers/ui.cjs');
const [port,graphics='webgpu',mode='positive']=process.argv.slice(2);
assert.match(port,/^\d{4,5}$/);assert.ok(+port>1023&&+port<65535);
assert.match(mode,/^(positive|negative)$/);assert.match(graphics,/^web(gl|gpu)$/i);
const positive=mode==='positive',url='http://127.0.0.1:'+port+'/',api=url+'api/ai-edit/v1/';
const fixture=W+'/fixtures';
const homes=fs.readdirSync(fixture,{withFileTypes:true}).filter(d=>d.isDirectory()&&!d.isSymbolicLink())
 .map(d=>fixture+'/'+d.name).filter(f=>fs.existsSync(f+'/sample.txt')&&fs.readFileSync(f+'/sample.txt','utf8').trim()==='plate')
 .filter(f=>fs.readdirSync(f).some(run=>/^run-\d+$/.test(run)&&fs.existsSync(f+'/'+run+'/READY')&&
   !fs.existsSync(f+'/'+run+'/STOP')&&fs.readFileSync(f+'/'+run+'/READY','utf8').trim()===url));
assert.equal(homes.length,1,'A single isolated tools/studio.py --sample plate runtime must own this port');
const home=homes[0],seed=JSON.parse(fs.readFileSync(home+'/initial.json'));
const source=()=>Object.fromEntries(Object.keys(seed).map(k=>{
 assert.match(k,/^[^/\\:]+\.(py|json)$/i);
 return [k,sha(fs.readFileSync(home+'/model/'+k))];
}));
assert.deepEqual(source(),seed);
const dir=W+'/evidence/list-'+mode+'-'+Date.now();
fs.mkdirSync(dir);
const log={mode,script:sha(fs.readFileSync(__filename)),identity:sha(fs.readFileSync(W+'/identity.json')),
 start:new Date().toISOString(),steps:[],blocked:[],errors:[],counts:{assist:0,cancel:0,edit:0,submit:0,receipt:0,apply:0}};
const counts=log.counts;
const save=()=>fs.writeFileSync(dir+'/browser.json',JSON.stringify(log,null,2));
const mark=(name,details={})=>{log.steps.push({name,...details,at:Date.now()});save();console.log(name,JSON.stringify(details))};
const words='只改这个孔，直径改到 8 毫米，孔深不变。';
async function run(){
 console.log(dir);
 const b=await chromium.launch({channel:'chrome',headless:true});
 const p=await b.newPage({viewport:{width:1770,height:1010},locale:'zh-CN'});
 p.setDefaultTimeout(25000);
 const ui=s=>p.locator('[data-ai-'+s+']');
 const shot=async name=>{await p.mouse.move(55,125);await p.screenshot({path:dir+'/'+name+'.png'})};
 const assets=new Map();
 p.on('response',r=>{if(r.request().resourceType()==='script')assets.set(new URL(r.url()).pathname,r)});
 p.on('pageerror',e=>log.errors.push(e.name));
 const wait=(suffix,ms=65000,ok=false)=>{
   const result=p.waitForResponse(r=>r.url().startsWith(api)&&r.url().endsWith('/'+suffix)&&(!ok||r.ok()),{timeout:ms});
   result.catch(()=>{});return result;
 };
 const read=async reply=>{const r=await reply;assert.ok(r.ok(),'HTTP '+r.status());return r.json()};
 const noSwitch=async()=>{
   const panel=ui('panel');
   await panel.waitFor();
   assert.doesNotMatch(await panel.textContent(),/本地规则|本地助手|Claude Code|选择修改方式|采用草稿/);
   assert.equal(await p.locator('[data-ai-engine],[data-ai-assist-adopt],.ai-engines').count(),0);
 };
 const paint=()=>p.evaluate(()=>new Promise(done=>{
   const e=window.__studioView.engine,off=e.onFramePresented(()=>{off();done()});e.requestFrame();
 }));
 async function ready(){
   await p.waitForFunction(()=>window.__studioView?.previewState.gate().allowed&&window.__studioView.engine.presentedFrame?.binding?.bindingStatus==='ready',null,{timeout:120000});
   const collapse=p.getByRole('button',{name:/收起检查器|Collapse the inspector/});
   if(await collapse.isVisible())await collapse.click();
   await ui('open').waitFor();await noSwitch();
   const backend=await p.evaluate(()=>window.__studioView.engine.backend);
   assert.equal(backend.toLowerCase(),graphics.toLowerCase());log.backend=backend;
 }
 async function pick(x,d,version){
   if((await ui('open').innerText()).trim()==='AI 修改')await ui('open').click();
   await p.evaluate(()=>window.__studioView.setCameraState({position:[-.004,-.018,.159],target:[0,0,.007],up:[0,0,1],projection:'orthographic',fov_deg:42}));
   await paint();await paint();
   const pt=await p.evaluate(({x,d})=>{
     const v=window.__studioView,e=v.engine,rect=e.domElement.getBoundingClientRect(),id=v.nodes[0].node_id;
     for(const a of [90,135,70,40,210,240,270,350]){
       const t=a*Math.PI/180,q=e.camera.position.clone().set(x+d/2*Math.cos(t),14,-d/2*Math.sin(t)).multiplyScalar(.001).applyMatrix4(v.nodeObject(id).matrixWorld).project(e.camera);
       const clientX=rect.x+(1+q.x)*rect.width/2,clientY=rect.y+(1-q.y)*rect.height/2;
       const hits=v.pickMeasurementCandidates({clientX,clientY}).map(h=>h.hit).filter(Boolean);
       if(document.elementFromPoint(clientX,clientY)===e.domElement&&hits.some(h=>h.kind==='edge'&&h.nodeId===id&&Math.abs(h.localCadPointMm[2]-14)<.08))return [clientX,clientY];
     }
   },{x,d});
   assert.ok(pt,'no visible rim');
   const hit=wait('targets/resolve',25000,true);
   await p.mouse.click(...pt);await p.mouse.move(55,125);
   const req=(await hit).request().postDataJSON(),target=await read(hit);
   assert.equal(req.head.versionId,version);assert.ok(target.blind);assert.deepEqual(target.entryMm,[x,0,14]);
   assert.deepEqual(target.bottomMm,[x,0,7]);assert.equal(target.diameterMm,d);assert.equal(target.depthMm,7);
   await ui('target').waitFor();await noSwitch();mark('picked',{version,x,d,depth:target.depthMm});
   return req;
 }
 let selected,fixtureOK=false,input=null,draft=null,preview=false,confirm=false,proof,receipt,board,task,apply;
 let hold=false,release,signal;
 const delayed=new Promise(ok=>release=ok),arrived=new Promise(ok=>signal=ok);
 let stage='load';
 // This hook runs only after ui.cjs has checked that the request stays on the same loopback origin.
 p.beforeSuggestion=async route=>{
   const req=route.request();
   if(!req.url().startsWith(api)||req.method()!=='POST')return route.continue();
   const k=req.url().slice(api.length),type=k.split('/').at(-1);
   try{
     const body=req.postDataJSON();
     if(k==='assist'){
       assert.ok(fixtureOK&&input&&selected);assert.equal(body.engine,'codex');assert.equal(body.delivery,undefined);
       assert.equal(body.text,input);assert.deepEqual(body.head,selected.head);assert.deepEqual(body.pick,selected.pick);
       input=null;assert.ok(++counts.assist<=(positive?1:2));
       const response=await route.fetch({maxRetries:0,maxRedirects:0,timeout:55000});
       assert.equal(response.status(),200);
       const ans=await response.json();assert.equal(ans.simulation,true);assert.equal(ans.engine,'codex');
       assert.equal(ans.requestId,body.requestId);assert.notEqual(ans.delivery,'live');
       if(positive){assert.equal(ans.status,'proposed');assert.ok(ans.draft);draft=ans.draft}
       if(hold){signal(ans);await delayed}
       return await route.fulfill({response});
     }
     if(k==='assist/cancel'){assert.ok(!positive&&hold);assert.equal(++counts.cancel,1)}
     if(k==='board/edit'){
       assert.ok(positive&&draft&&stage==='propose');assert.equal(++counts.edit,1);
       assert.equal(body.action.op,'add');assert.equal(body.action.text,draft);assert.equal(body.action.original,words);
       assert.deepEqual(body.head,selected.head);assert.deepEqual(body.action.pick,selected.pick);assert.equal(body.revision,0);
     }
     if(type==='submit'){
       assert.ok(positive&&preview&&task);assert.equal(++counts.submit,1);preview=false;
       assert.deepEqual(body.head,selected.head);log.submit=k;
       if(k==='batches/submit')assert.equal(body.revision,board.revision);
       else {assert.equal(k,'submit');assert.deepEqual(body.pick,task.pick);assert.equal(body.text,draft)}
     }
     if(type==='review-receipt'||type==='apply'){
       assert.ok(positive&&confirm&&proof);assert.deepEqual(body.proof,proof);
       if(type==='review-receipt'){
         assert.equal(++counts.receipt,1);assert.equal(body.bindingId,pair+'-B');
         const response=await route.fetch({maxRetries:0,maxRedirects:0});
         assert.equal(response.status(),200);receipt=(await response.json()).receipt;assert.ok(receipt);
         return await route.fulfill({response});
       }
       assert.equal(++counts.apply,1);assert.ok(receipt&&body.receipt===receipt);assert.equal(body.confirm,true);confirm=false;
       const response=await route.fetch({maxRetries:0,maxRedirects:0,timeout:265000});
       assert.equal(response.status(),200);apply=await response.json();return await route.fulfill({response});
     }
     if(type==='preview'||k.startsWith('drafts/')||k==='notes/save')throw Error('unrequested mutation');
     return await route.continue();
   }catch(e){
     log.blocked.push({type,stage,line:e.stack?.split('\n').find(l=>l.includes('check-list.cjs'))?.match(/:(\d+):\d+/)?.[1]});
     save();await route.abort('blockedbyclient').catch(()=>{});
   }
 };
 async function shown(s){
   await p.locator('[data-ai-side='+s+'][aria-pressed=true]').waitFor();
   await p.waitForFunction(s=>window.__studioView.engine.presentedFrame?.binding?.bindingId.endsWith('-'+s),s);
   await paint();
   const binding=await p.evaluate(()=>window.__studioView.engine.presentedFrame.binding);
   assert.equal(binding.bindingStatus,'ready');pair??=binding.bindingId.slice(0,-2);
   assert.equal(binding.bindingId,pair+'-'+s);await noSwitch();mark('presented',{side:s});
 }
 let pair;
 try{
   const caps=wait('capabilities'),initial=wait('board');
   await p.goto(url+(graphics.toLowerCase()==='webgl'?'?webgl':''),{timeout:65000});
   const config=await read(caps);
   assert.equal(config.agents.simulation,true);assert.deepEqual(config.agents.engines,['codex']);
   assert.equal(config.agents.providers.codex.mode,'fixture');assert.equal(config.batchEnabled,true);
   assert.equal(config.head.versionId,'V0');assert.equal(config.head.headGeneration,0);
   await ready();
   const first=await read(initial);assert.equal(first.revision,0);assert.deepEqual(first.items,[]);
   const asset=new URL(await p.locator('script[type=module][src]').first().getAttribute('src'),url).pathname;
   assert.match(asset,/^\/assets\/[\w-]+\.js$/);
   log.bundle=sha(await assets.get(asset).body());
   assert.equal(log.bundle,sha(fs.readFileSync(W+'/src-course/src/simplecadapi/editor/webui'+asset)));
   fixtureOK=true;mark('verified fixture',{graphics:log.backend,sourceUnchanged:true});
   selected=await pick(-16,6,'V0');
   assert.deepEqual(config.head,selected.head);
   assert.equal(await ui('text').count(),1);
   await ui('assist-request').waitFor();
   await ui('text').fill(positive?words:'孔径加大一点');
   await shot('selected');assert.equal(counts.assist,0);
   const result=wait('assist'),changed=positive?wait('board/edit'):undefined;
   stage=positive?'propose':'clarify';input=positive?words:'孔径加大一点';
   await ui('assist-request').click();
   const answer=await read(result);assert.equal(counts.assist,1);assert.equal(answer.simulation,true);
   if(!positive){
     assert.equal(answer.status,'clarify');assert.equal(answer.draft,null);
     await ui('assist-answer=clarify').waitFor();await noSwitch();await shot('clarify');
     assert.equal(await ui('row').count(),0);assert.equal(counts.edit,0);
     mark('clarification stays out of list');
     stage='cancel';hold=true;
     await ui('text').fill(words);input=words;
     const late=wait('assist');await ui('assist-request').click();
     const ans=await Promise.race([arrived,late.then(()=>{throw Error('expected delayed response')})]);
     assert.equal(ans.status,'proposed');assert.ok(ans.draft);
     const cancelled=wait('assist/cancel');await ui('assist-cancel').click();
     assert.ok((await cancelled).ok());release();await late;await p.waitForTimeout(450);
     await noSwitch();assert.equal(await ui('row').count(),0);await shot('cancelled');
     const persisted=wait('board'),versions=wait('versions');await p.reload();await ready();
     const board0=await read(persisted);assert.deepEqual(board0.items,[]);assert.equal(board0.revision,0);
     assert.equal((await read(versions)).head.versionId,'V0');
     assert.deepEqual(source(),seed);assert.deepEqual(counts,{assist:2,cancel:1,edit:0,submit:0,receipt:0,apply:0});
     mark('cancelled proposal ignored after delivery and reload');
   }else{
     assert.equal(answer.status,'proposed');assert.equal(answer.draft,draft);
     board=await read(changed);assert.equal(board.items.length,1);assert.equal(board.revision,1);
     task=board.items[0];
     assert.deepEqual(task.pick,selected.pick);assert.deepEqual(task.head,selected.head);
     assert.equal(task.original,words);assert.equal(task.messages[0].text,draft);assert.equal(task.intent.requestText,draft);assert.equal(task.intent.diameterMm,8);assert.equal(task.stale,false);
     assert.equal(task.target.diameterMm,6);assert.equal(task.target.depthMm,7);assert.deepEqual(task.target.entryMm,[-16,0,14]);
     await ui('row').waitFor();assert.equal(await ui('row').count(),1);await noSwitch();
     await ui('row').scrollIntoViewIfNeeded();await shot('listed');
     assert.deepEqual(counts,{assist:1,cancel:0,edit:1,submit:0,receipt:0,apply:0});
     assert.deepEqual(source(),seed);mark('listed only',{before:6,after:8,depth:7,revision:board.revision,exactDraft:true});
     // Force the server-backed list to be read again, rather than relying on component state.
     const persisted=wait('board'),v0=wait('versions');await p.reload();await ready();
     const old=await read(persisted);assert.equal(old.items.length,1);assert.equal(old.items[0].id,task.id);
     assert.equal(old.items[0].original,words);assert.equal(old.items[0].messages[0].text,draft);assert.equal(old.revision,board.revision);
     assert.equal((await read(v0)).head.versionId,'V0');assert.equal(counts.submit,0);
     await ui('row').waitFor();mark('pending item persisted at V0');
     stage='preview';const review=wait('review',460000);preview=true;
     await ui('batch').click();
     await p.locator('[data-ai-side=B][aria-pressed=true],[data-ai-error]').first().waitFor({timeout:450000});
     assert.equal(await ui('error').count(),0,'preview error');
     const report=await read(review);proof=report.proof;
     assert.deepEqual(proof.head,selected.head);assert.equal(!!report.batch,log.submit==='batches/submit');
     if(report.batch){
       assert.equal(report.batch.partial,false);assert.equal(report.batch.revision,board.revision);
       assert.deepEqual(report.batch.included,[task.id]);assert.deepEqual(report.batch.excluded,[]);
       assert.equal(report.batch.items.length,1);assert.deepEqual(report.batch.items[0].ids,[task.id]);
     }
     const change=report.batch?report.batch.items[0]:{before:report.target,after:report.after};
     assert.equal(change.before.diameterMm,6);assert.equal(change.after.diameterMm,8);
     for(const h of [change.before,change.after]){assert.deepEqual(h.entryMm,[-16,0,14]);assert.equal(h.depthMm,7)}
     const expected=Math.PI*(8**2-6**2)*7/4;
     assert.ok(Math.abs(report.measured-expected)<1e-6);
     await shown('B');await shot('preview');
     await ui('side=A').click();await shown('A');assert.ok(await ui('apply').isDisabled());
     await ui('side=B').click();await shown('B');assert.ok(await ui('apply').isEnabled());
     assert.equal(counts.submit,1);assert.equal(counts.apply,0);assert.equal(counts.receipt,0);
     assert.deepEqual(source(),seed);mark('manual preview',{endpoint:log.submit,removedMm3:report.measured});
     stage='confirm';const post=wait('apply',275000),catalogue=wait('versions',315000),archive=wait('board',315000);
     confirm=true;await ui('apply').click();assert.ok((await post).ok());
     assert.equal(apply.status,'applied');assert.equal(apply.version.versionId,'V1');assert.equal(apply.version.headGeneration,1);
     const versions=await read(catalogue);assert.equal(versions.head.versionId,'V1');assert.equal(versions.head.headGeneration,1);
     assert.equal(versions.versions.length,2);const stored=await read(archive);
     await ready();await shot('saved');
     assert.ok(stored.archives.some(record=>record.versionId==='V1'&&record.items.length===1));
     if(log.submit==='batches/submit'){assert.equal(stored.items.length,0);assert.equal(stored.archives[0].items[0].id,task.id)}
     mark('confirmed and reloaded',{version:versions.head.versionId,pending:stored.items.length,archives:stored.archives.length});
     stage='check';await pick(-16,8,'V1');await pick(16,6,'V1');await shot('rechecked');
     assert.deepEqual(counts,{assist:1,cancel:0,edit:1,submit:1,receipt:1,apply:1});
   }
   assert.deepEqual(log.errors,[]);assert.deepEqual(log.blocked,[]);
   log.passed=true;mark('PASS',counts);
 }catch(err){
   log.passed=false;log.failure={stage,name:err.name,line:err.stack?.split('\n').find(l=>l.includes('check-list.cjs'))?.match(/:(\d+):\d+/)?.[1]};
   await shot('failed').catch(()=>{});
   console.error('FAIL',log.failure,log.blocked);
   process.exitCode=1;
 }finally{release();save();await b.close()}
}
run().catch(e=>{console.error(e.name,String(e.message).split("\n")[0].slice(0,160));process.exitCode=1});
