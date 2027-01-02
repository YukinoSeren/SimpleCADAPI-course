import {createElement} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {describe,expect,it} from "vitest";
import {AssistantPanel} from "./AssistantPanel";
import {AssistConversation,available,providerFor,type Agents,type Assistant,type ChatState,type Provider} from "@/lib/ai-assistant";
import type {AiPick} from "@/lib/ai-contract";

const head={versionId:"V4",headGeneration:8,manifestDigest:"snapshot-4"};
const pick={kind:"edge",bindingId:"model",occurrenceKey:"housing",definitionBindingKey:"bracket",
  topologyToken:"edge_8",sceneGeneration:7,poseRevision:14,localPointMm:[-16,3,14]} as AiPick;

function deferred(){
  let release!:(value:unknown)=>void,fail!:(error:Error)=>void;
  const promise=new Promise<unknown>((resolve,reject)=>{release=resolve;fail=reject});
  return {promise,release,fail};
}
function setup(engine:Assistant="codex",provider?:Provider){
  let current=true;
  const requests:{route:string;body:any}[]=[];
  const pending:ReturnType<typeof deferred>[]=[];
  const permits:(()=>boolean)[]=[];
  let value:ChatState={phase:"idle",history:[]};
  const session=new AssistConversation({engine,provider,head,pick,current:()=>current,
    change:next=>{value=next},
    createId:()=>crypto.randomUUID().replaceAll("-",""),
    send:async(route,body,active)=>{
      requests.push({route,body});
      if(route==="assist/cancel")return {cancelled:true};
      permits.push(active!);
      const step=deferred();pending.push(step);
      return step.promise;
    },
  });
  return {session,requests,pending,permits,state:()=>value,expire(){current=false},
    reply(index:number,overrides:Record<string,unknown>={}){
      pending[index].release({
        engine,requestId:requests.filter(r=>r.route==="assist")[index].body.requestId,conversation:"turn-"+index,
        simulation:true,model:"demo-"+engine,status:"proposed",text:"保留其他孔。",
        draft:"直径改到 7 mm，孔深不变，只改这个孔。",shared:true,...overrides,
      });
    },
  };
}

describe("provider bound assistant controls",()=>{
  const mixed:Agents={simulation:false,engines:["codex","claude"],providers:{
    codex:{mode:"live",model:"codex-test"},
    claude:{mode:"fixture",model:"claude-test"},
  }};
  const real={simulation:false,delivery:"live",model:"codex-test"};

  function panel(provider:Provider, input="目标孔深 8 毫米", locked=false) {
    return renderToStaticMarkup(createElement(AssistantPanel,{
      provider,pick,head,locked,input,onBusy:()=>{throw Error("render changed request state")},
      add:async()=>{throw Error("render added a proposal")},
      store:{invalidation:4,reviewing:false,gate:()=>({allowed:true,state:{bindingId:"model"}})} as any,
      viewRef:{current:{engine:{currentBindingId:"model"}}} as any,
    }));
  }
  it("shows a single Codex action, no provider picker, draft adoption or second input",()=>{
    const html=panel(providerFor(mixed,"codex")!);
    expect(html).toContain("已有的 ChatGPT 登录");
    expect(html).toContain("获取建议并加入清单");
    expect(html).not.toMatch(/本地规则|本地助手|Claude|采用草稿|data-ai-engine|<textarea/i);
    expect(html.match(/data-ai-assist-request/g)).toHaveLength(1);
  });
  it("discloses the model, data and cost before sending",()=>{
    const live=panel({mode:"live",model:"model-a"});
    expect(live).toContain('data-ai-delivery="live"');
    expect(live).toContain('aria-describedby="ai-send-scope"');
    expect(live).toContain("model-a");
    for(const term of ["孔径","孔深","共享标记","6 条","额度","工程文件","截图"])expect(live).toContain(term);
    expect(live).not.toContain("离线模拟");
    const fixture=panel({mode:"fixture",model:"fixture-a"});
    expect(fixture).toContain("离线模拟");
    expect(fixture).not.toContain("ai-send-scope");
  });
  it.each(["", "  "])("disables requests for empty input %j and locked lists",text=>{
    const provider=providerFor(mixed,"codex")!;
    expect(panel(provider,text)).toContain('disabled=""');
    expect(panel(provider,"改为 8 毫米",true)).toContain('disabled=""');
    expect(panel(provider)).not.toContain('disabled=""');
  });
  it("fails closed for incomplete, disabled or contradictory profiles",()=>{
    for(const profile of [
      {...mixed,engines:["claude"]},{...mixed,providers:{}},{...mixed,providers:null},
      {...mixed,simulation:true},{...mixed,providers:{codex:{mode:"disabled",model:"no"}}},
      {...mixed,providers:{codex:{mode:"other",model:"no"}}},
      {...mixed,providers:{codex:{mode:"live",model:" "}}}
    ]){
      expect(available(profile as Agents,"codex")).toBe(false);
      expect(available(profile as Agents,"local")).toBe(true);
    }
    expect(providerFor(mixed,"claude")).toEqual({mode:"fixture",model:"claude-test"});
  });

  it.each(["codex","claude"] as const)("sends %s only after the user asks and binds live follow-ups",async engine=>{
    const model=engine+"-chosen",t=setup(engine,{mode:"live",model});
    expect(t.requests).toEqual([]);
    const first=t.session.ask("改孔深");
    expect(t.requests[0].body).toEqual({engine,pick,head,text:"改孔深",delivery:"live",conversation:null,
      requestId:expect.stringMatching(/^[a-f0-9]{32}$/)});
    t.reply(0,{...real,model,status:"clarify",draft:null});await first;
    expect(t.session.take()).toBeUndefined();
    const follow=t.session.ask("改到 8 毫米");
    expect(t.requests[1].body).toMatchObject({engine,delivery:"live",conversation:"turn-0"});
    t.reply(1,{...real,model,draft:"孔深改成 8 毫米，孔径不变，只改这个孔"});await follow;
    expect(t.session.take()).toContain("8 毫米");
    expect(t.requests.map(x=>x.route)).toEqual(["assist","assist"]);
  });
  it("never upgrades the fixture request or trusts a different response mode",async()=>{
    for(const bad of [{model:"unexpected"},{delivery:"live"},{simulation:false}]){
      const t=setup("claude",providerFor(mixed,"claude"));
      const pending=t.session.ask("直径加 1 毫米");
      expect(t.requests[0].body).not.toHaveProperty("delivery");
      t.reply(0,{model:"claude-test",...bad});await pending;
      expect(t.state().phase).toBe("error");
      expect(t.session.take()).toBeUndefined();
    }
  });
  it.each([{simulation:true},{delivery:undefined},{delivery:"fixture"},{engine:"claude"},{model:"different"}])(
    "rejects mixed live response %j without retries",async bad=>{
      const t=setup("codex",providerFor(mixed,"codex"));
      const pending=t.session.ask("孔径改成 7 毫米");
      t.reply(0,{...real,...bad});await pending;
      expect(t.state().phase).toBe("error");
      expect(t.session.take()).toBeUndefined();
      expect(t.requests).toHaveLength(1);
    });
  it.each(["unmount","cancelled","stale"] as const)("revokes a live permit on %s before send or late delivery",async reason=>{
    const t=setup("codex",providerFor(mixed,"codex"));
    const first=t.session.ask("孔径改成 7 毫米");
    expect(t.permits[0]()).toBe(true);
    await t.session.reset(reason);
    expect(t.permits[0]()).toBe(false);
    expect(t.requests[1]).toEqual({route:"assist/cancel",body:{requestId:t.requests[0].body.requestId}});
    t.reply(0,real);await first;
    expect(t.session.take()).toBeUndefined();
    expect(t.state().history).toEqual([]);
    expect(t.requests).toHaveLength(2);
  });
  it("revokes live requests on target change and never retries a failed submission",async()=>{
    const t=setup("codex",providerFor(mixed,"codex"));
    const first=t.session.ask("孔径改成 7 毫米");
    t.expire();
    expect(t.permits[0]()).toBe(false);
    t.pending[0].fail(Error("timeout"));await first;
    expect(t.state().phase).toBe("error");
    expect(t.session.take()).toBeUndefined();
    expect(t.requests).toHaveLength(1);
  });
});

describe("offline only assistant controls",()=>{
  it("does not assume a model if a service advertises no explicit capability",()=>{
    expect(providerFor(undefined,"codex")).toBeUndefined();
    expect(available({simulation:false,engines:["codex"]},"codex")).toBe(false);
    expect(available({simulation:true,engines:["claude"]},"codex")).toBe(false);
  });
  it("never upgrades a simulation-only profile to a real request",()=>{
    expect(providerFor({simulation:true,engines:["codex","claude"]},"codex")).toEqual({mode:"fixture"});
    expect(providerFor({simulation:true,engines:["codex"],providers:{codex:{mode:"live",model:"abc"}}},"codex")).toBeUndefined();
  });
  for(const engine of ["codex","claude"] as const){
    it(engine+" rotates the conversation token, asks explicitly and only supplies a local draft",async()=>{
      const t=setup(engine);
      expect(t.requests).toHaveLength(0);
      await t.session.ask("  ");
      expect(t.requests).toHaveLength(0);
      const first=t.session.ask("直径增加一点");
      await t.session.ask("重复点击");
      expect(t.requests).toEqual([{route:"assist",body:{engine,head,pick,text:"直径增加一点",conversation:null,
        requestId:expect.stringMatching(/^[a-f0-9]{32}$/)}}]);
      t.reply(0,{status:"clarify",draft:null,text:"请说明目标孔径。"});
      await first;
      expect(t.state().phase).toBe("clarify");
      expect(t.session.take()).toBeUndefined();
      const second=t.session.ask("强度要求呢");
      expect(t.requests[1].body.conversation).toBe("turn-0");
      t.reply(1,{status:"advice",draft:null});
      await second;
      expect(t.session.take()).toBeUndefined();
      const third=t.session.ask("改为7毫米");
      expect(t.requests[2].body.conversation).toBe("turn-1");
      t.reply(2);
      await third;
      expect(t.state().history).toHaveLength(3);
      expect(t.session.take()).toContain("7 mm");
      expect(t.session.take()).toBeUndefined();
      expect(t.requests.map(s=>s.route)).toEqual(["assist","assist","assist"]);
    });
  }
  it("sends a single cancellation, ignores delayed responses, and starts over",async()=>{
    const t=setup(),old=t.session.ask("改到7");
    await t.session.reset("cancelled");
    expect(t.requests[1]).toEqual({route:"assist/cancel",body:{requestId:t.requests[0].body.requestId}});
    const next=t.session.ask("改到9");
    expect(t.requests[2].body.conversation).toBeNull();
    t.reply(1,{draft:"直径改成9毫米"});await next;
    t.reply(0);await old;
    expect(t.state().history).toHaveLength(1);
    expect(t.session.take()).toBe("直径改成9毫米");
    expect(t.requests).toHaveLength(3);
  });
  it("unmount retires in-flight responses including transport errors without retries",async()=>{
    const t=setup(),old=t.session.ask("改到7");
    await t.session.reset("unmount");
    t.pending[0].fail(Error("lost"));await old;
    expect(t.session.take()).toBeUndefined();
    expect(t.requests.map(q=>q.route)).toEqual(["assist","assist/cancel"]);
  });
  it.each([{engine:"claude"},{simulation:false},{requestId:"another"},{status:"advice"},{conversation:null},
    {draft:""},{shared:null},{model:""},{draft:"x".repeat(301)}])("rejects a mismatched response %j",async invalid=>{
      const t=setup(),first=t.session.ask("改到7毫米");
      t.reply(0,invalid);await first;
      expect(t.state().phase).toBe("error");
      expect(t.session.take()).toBeUndefined();
      expect(t.requests).toHaveLength(1);
    });
  it.each([{conversation:"turn-0"},{model:"new-backend"}])("rejects stale context %j and clears prior draft",async bad=>{
    const t=setup(),first=t.session.ask("改孔");
    t.reply(0);await first;
    const next=t.session.ask("孔深呢");
    t.reply(1,bad);await next;
    expect(t.session.take()).toBeUndefined();
    expect(t.state().history).toEqual([]);
  });
  it("a changed target prevents adopting a suggestion delivered before or after the change",async()=>{
    for(const when of ["pending","proposed"]){
      const t=setup(),pending=t.session.ask("改到7毫米");
      if(when==="pending")t.expire();
      t.reply(0);await pending;
      t.expire();
      expect(t.session.take()).toBeUndefined();
      expect(t.state().history).toEqual([]);
      await t.session.ask("重新提交");
      expect(t.requests).toHaveLength(1);
    }
  });
  it("editing a follow-up withdraws the old draft immediately",async()=>{
    const t=setup(),first=t.session.ask("改到7毫米");
    t.reply(0);await first;
    t.session.updated();
    expect(t.session.take()).toBeUndefined();
    expect(t.state().history).toHaveLength(1);
  });
});
