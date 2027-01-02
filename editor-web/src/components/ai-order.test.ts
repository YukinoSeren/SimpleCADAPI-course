/** Transport-level perturbation of the actual component and its review validator.
 * No DOM, networking or clocks. Browser tests supply the rendering evidence. */
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import ts from "typescript";
import { it } from "vitest";
import { bindReview } from "@/lib/ai-board";

const code = ts.transpileModule(readFileSync(new URL("./AiEdit.tsx",import.meta.url),"utf8"), {
  fileName:"AiEdit.tsx",
  compilerOptions:{module:ts.ModuleKind.CommonJS, jsx:ts.JsxEmit.ReactJSX, target:ts.ScriptTarget.ES2022},
}).outputText;

const tick=()=>new Promise<void>(done=>setImmediate(done));
function deferred() {
  let resolve!:(value:unknown)=>void, reject!:(err:Error)=>void;
  const promise=new Promise((yes,no)=>{resolve=yes;reject=no});
  return {promise,resolve,reject};
}

const target = {entryMm:[2,7,13], depthMm:4, diameterMm:3};
const operation = {id:"alpha",ids:["alpha"]};
const complete = {
  revision:2, items:[{id:"alpha",target,intent:{diameterMm:5}}],
  graph:{partial:false,included:["alpha"], excluded:[], operations:[operation]},
};
const report = (taskId:string) => ({
  proof:{taskId, head:{versionId:"V0"}, sceneDigest:"B", batchRevision:2, partial:false, batchDigest:"frozen"},
  batch:{revision:2, ...complete.graph,
    items:[{...operation,before:target,after:{...target,diameterMm:5}}]},
});
const job = (id:string,sequence:number,status="running") => ({
  id,sequence,status,message:status+"-"+id+"-"+sequence,preview:status==="ready"?id:""
});

class TestApiError extends Error {status=0}
function setup(options:{
  route:(path:string, body:any)=>Promise<any>;
  load?:(id:string)=>Promise<void>;
  review?:(id:string)=>any;
  resume?:string;
  versions?:()=>Promise<unknown>;
}) {
  let ptr=0;
  const hooks:any[]=[];
  const effects:(()=>unknown)[]=[];
  const timers:(()=>void)[]=[];
  const updates:string[]=[];
  const frames:string[]=[];
  const calls:string[]=[];
  const mock = {
    useRef(value:any) { return hooks[ptr++] ??= {current:value}; },
    useEffect(fn:()=>unknown) {
      const i=ptr++;
      if(!(i in hooks)){hooks[i]=1;effects.push(fn);}
    },
    useState(value:any) {
      const i=ptr++;
      if(!(i in hooks))hooks[i]=value;
      return [hooks[i],(next:any)=>{
        hooks[i]=typeof next==="function" ? next(hooks[i]) : next;
        if(typeof next==="string")updates.push(next);
      }];
    },
  };
  const preview = {
    ApiError:TestApiError,
    startTimer:()=>()=>{},
    async call(path:string, body:any) {
      calls.push(path);
      switch(path) {
        case "capabilities":return {};
        case "versions":return options.versions?options.versions():{head:{versionId:"V0"},versions:[]};
        case "drafts":return {items:[]};
        case "board":return complete;
        case "requests/cancel":return {status:"cancelled"};
      }
      const [root,id,action]=path.split("/");
      if(root==="previews" && action==="review")return (options.review??report)(id);
      if(root==="previews" && action==="begin-view")return {challenge:"test"};
      return options.route(path,body);
    },
    async loadPair(id:string){await options.load?.(id);return {id,B:{digest:"B",nonce:"test"}};},
    async present(_ctrl:unknown,pair:{id:string},side:string){frames.push(pair.id+"-"+side);return {};},
    async acknowledge(){},
  };
  const noop=()=>{};
  const jsx=(type:string, props:any)=>({type,props});
  const imports:Record<string,unknown>={
    react:mock,"react/jsx-runtime":{jsx,jsxs:jsx,Fragment:"fragment"},
    "@/lib/ai-preview":preview, "@/components/ui/button":{Button:"button"},
    "@/lib/ai-contract":{}, "@/lib/ai-board":{bindReview},
    "@/lib/ai-session":{rememberRequest:noop,forgetRequest:noop,pendingRequest:options.resume},
    "./AssistantPanel":{AssistantPanel:"assistant"},
    "@/lib/ai-assistant":{providerFor:()=>undefined},
    "./AiChange":{SourceDetails:"source"},
    "./LocalAxes":{LocalAxes:"axes"},
    "./DimensionComposer":{DimensionComposer:"compose"},
    "./AiHistory":{HistoryPanel:"history",HistoryComparison:"comparison",VersionNotesPanel:"notes"},
    "./useVersionNotes":{useVersionNotes:()=>({})},
    "./AiBoard":{AiBoard:"board"}, "./AiReview":{ReviewPanel:"review"},
    "./useLocalBoard":{useLocalBoard:()=>({board:complete})}, "./ai-edit.css":{},
  };
  const compiled:any={};
  new Function("require","exports","window","crypto",code)((path:string)=>{
    assert.ok(Object.hasOwn(imports,path),"missing test import "+path);
    return imports[path];
  }, compiled,{setTimeout:(fn:()=>void)=>timers.push(fn)},crypto);
  function get(name:string) {
    let found:any;
    function visit(v:any) {
      if(Array.isArray(v))return v.forEach(visit);
      if(!v?.props)return;
      if(name in v.props)found=v.props;
      visit(v.props.children);
    }
    ptr=0;
    visit(compiled.AiEdit({tools:{stop:noop},highlight:noop,store:{}}));
    for(const effect of effects.splice(0))effect();
    return found;
  }
  return {calls,frames,updates,get,
    async start(){get("data-ai-panel");await tick();},
    async advance(){assert.ok(timers.length);timers.shift()!();await tick();},
    run(){return get("submit").submit();},
    stop(){return get("data-ai-cancel").onClick();},
  };
}

it("waits for the real head before enabling a reconnect after a hard reload",async()=>{
  const versions=deferred();
  const h=setup({resume:"stored",versions:()=>versions.promise,async route(path){throw Error(path)}});
  await h.start();
  assert.equal(h.get("data-ai-reconnect").disabled,true);
  assert.ok(!h.calls.includes("requests/status"));
  versions.resolve({head:{versionId:"V0"},versions:[]});
  await tick();
  assert.ok(!h.get("data-ai-reconnect").disabled);
  assert.ok(!h.calls.includes("requests/status"));
});
it("retries only the head read when the first version request fails",async()=>{
  let count=0;
  const h=setup({resume:"stored",async versions(){
    if(count++===0)throw Error("transport interrupted");
    return {head:{versionId:"V0"},versions:[]};
  },async route(path){throw Error(path)}});
  await h.start();
  assert.equal(h.get("data-ai-reconnect").disabled,true);
  await h.get("data-ai-retry-sync").onClick();
  assert.ok(!h.get("data-ai-reconnect").disabled);
  assert.ok(!h.get("data-ai-error"));
  assert.equal(count,2);
  assert.ok(!h.calls.includes("requests/status"));
  assert.ok(!h.calls.some(path=>path.endsWith("submit")));
});

it("128 reordered batch deliveries cannot repaint or re-dispatch after cancellation", async () => {
  for(let scenario=0;scenario<128;scenario++){
    const hold=deferred();
    const dropped=!!(scenario&1), lateFailure=!!(scenario&2), lostMesh=!!(scenario&4);
    const duplicates=(scenario>>3)&3, morePolls=scenario>>5;
    let accepts=0, polled=0;
    const h=setup({
      async route(path) {
        if(path==="batches/submit"){
          accepts++;
          if(accepts===1&&dropped)throw Error("ack lost");
          return job(accepts===1?"old":"new",5);
        }
        if(path==="requests/status")return job("old",5);
        if(path==="jobs/new")return job("new",6,"blocked");
        assert.equal(path,"jobs/old");
        if(++polled<=duplicates)return job("old",polled===2?5:2,"ready");
        if(polled<=duplicates+morePolls)return job("old",5+polled);
        return lostMesh ? job("old",20,"ready") : hold.promise;
      },
      load:lostMesh?async id=>{assert.equal(id,"old");await hold.promise;}:undefined,
    });
    await h.start();
    const old=h.run();
    await tick();
    for(let i=0;i<=duplicates+morePolls;i++)await h.advance();
    await h.stop();
    assert.equal(h.get("data-ai-status").children,"已取消，样件未修改。");
    const fresh=h.run();
    await tick();
    const previous=h.updates.length;
    lateFailure ? hold.reject(Error("late")) : hold.resolve(job("old",30,"ready"));
    await old;
    assert.deepEqual(h.updates.slice(previous),[]);
    assert.deepEqual(h.frames,[]);
    assert.equal(h.get("data-ai-status").children,"running-new-5");
    assert.equal(h.calls.filter(p=>p==="requests/status").length,dropped?1:0);
    assert.equal(h.calls.filter(p=>p.endsWith("/review")).length,lostMesh?1:0);
    assert.ok(!h.calls.some(p=>p.endsWith("/begin-view")||p.endsWith("/review-receipt")||p.endsWith("/apply")));
    await h.advance();
    await fresh;
    assert.equal(accepts,2);
  }
});

it("reload only reopens the original job and drops the old frame identity", async () => {
  const h=setup({
    resume:"stored",
    async route(path,body) {
      if(path==="requests/status"){assert.equal(body.key,"stored");return job("old",9,"ready");}
      assert.equal(path,"jobs/old/reopen");
      return {...job("old",9,"ready"),preview:"fresh"};
    },
    review:id=>{assert.equal(id,"fresh");return report("old");},
  });
  await h.start();
  assert.ok(!h.calls.includes("requests/status"));
  await h.get("data-ai-reconnect").onClick();
  assert.deepEqual(h.frames,["fresh-B"]);
  assert.ok(!h.calls.some(path=>path.includes("previews/old")||path.endsWith("/submit")||path.endsWith("/apply")));
});

it.each(["foreign job","wrong proof","missing batch","different revision","different head","wrong hole","partial downgrade"])(
  "rejects %s before installing a mesh",async mode=>{
    const h=setup({
      async route(path) {
        if(path==="batches/submit")return job("old",5);
        assert.equal(path,"jobs/old");
        return job(mode==="foreign job"?"other":"old",6,"ready");
      },
      review:id=>{
        const result:any=report(id);
        switch(mode){
          case "wrong proof":result.proof.taskId="other";break;
          case "missing batch":delete result.batch;break;
          case "different revision":result.proof.batchRevision=result.batch.revision=1;break;
          case "different head":result.proof.head.headGeneration=2;break;
          case "wrong hole":result.batch.items[0].after.entryMm=[0,0,0];break;
          case "partial downgrade":result.proof.partial=true;break;
        }
        return result;
      },
    });
    await h.start();
    const run=h.run();
    await tick();await h.advance();await run;
    assert.deepEqual(h.frames,[]);
    assert.equal(h.calls.at(-1),"requests/cancel");
    assert.equal(h.calls.filter(path=>path==="batches/submit").length,1);
  }
);
it.each(["poll","pair"] as const)("keeps the original key when %s loses transport; no automatic resubmit",async where=>{
  let pending="";
  let loaded=false;
  const h=setup({
    async route(path,body){
      if(path==="batches/submit"){pending=body.key;return job("existing",1);}
      if(path==="jobs/existing"){
        if(where==="poll")throw new TestApiError("offline");
        return job("existing",2,"ready");
      }
      if(path==="requests/status"){
        assert.equal(body.key,pending);return job("existing",2,"ready");
      }
      assert.equal(path,"jobs/existing/reopen");
      return {...job("existing",3,"ready"),preview:"rebound"};
    },
    load:async id=>{
      if(where==="pair"&&!loaded){loaded=true;throw new TestApiError("interrupted");}
      assert.equal(id,"rebound");
    },
    review:()=>report("existing"),
  });
  await h.start();
  const run=h.run();await tick();await h.advance();await run;
  assert.deepEqual(h.frames,[]);
  assert.ok(!h.calls.includes("requests/cancel"));
  assert.ok(!h.calls.includes("requests/status"));
  await h.get("data-ai-reconnect").onClick();
  assert.deepEqual(h.frames,["rebound-B"]);
  assert.equal(h.calls.filter(x=>x==="batches/submit").length,1);
  assert.ok(!h.calls.some(path=>path.endsWith("/apply")||path.endsWith("/review-receipt")));
});
