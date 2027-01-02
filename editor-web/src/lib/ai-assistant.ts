import type { AiPick } from "./ai-contract";
import type { Head } from "./ai-history";

export type Assistant = "codex" | "claude";
export type Engine = "local" | Assistant;
export type Agents = {
  simulation:boolean;
  engines:unknown;
  providers?:Partial<Record<Assistant,{mode:"live"|"fixture"|"disabled"; model:string}>>;
};
export type Provider = {mode:"live"; model:string} | {mode:"fixture"; model?:string};
export type Suggestion = {
  simulation:boolean;
  delivery?:"live"|"fixture";
  engine:Assistant;
  requestId:string;
  conversation:string;
  status:"proposed"|"clarify"|"advice";
  text:string;
  draft:string|null;
  shared:boolean;
  model:string;
};
type Transport=(route:"assist"|"assist/cancel",body:unknown,active?:()=>boolean)=>Promise<unknown>;
type Interaction={input:string;answer:Suggestion};
export type ChatState={
  phase:"idle"|"pending"|"cancelled"|"error"|Suggestion["status"];
  history:Interaction[];
  message?:string;
  pendingText?:string;
  draft?:string;
};
type Options={
  engine:Assistant;
  provider?:Provider;
  head:Head;
  pick:AiPick;
  current:()=>boolean;
  send:Transport;
  change:(value:ChatState)=>void;
  createId:()=>string;
};

const present=(v:unknown):v is string=>typeof v==="string"&&v.trim().length>0;

// Only an explicit per-engine capability may opt into live delivery.
// Older editors advertised one boolean for both simulators.
export function providerFor(agents:Agents|undefined,key:Assistant):Provider|undefined{
  if(!agents || typeof agents.simulation!=="boolean" ||
      !Array.isArray(agents.engines) || !agents.engines.includes(key))return;
  if(!Object.hasOwn(agents,"providers"))return agents.simulation ? {mode:"fixture"} : undefined;
  const row=agents.providers?.[key];
  if(!row || !present(row.model))return;
  if(row.mode==="fixture")return {mode:"fixture",model:row.model};
  if(row.mode==="live" && !agents.simulation)return {mode:"live",model:row.model};
}

export function available(agents:Agents|undefined,key:Engine){
  return key==="local" || !!providerFor(agents,key);
}

function verified(value:unknown,engine:Assistant,id:string,provider:Provider,previous?:Suggestion):value is Suggestion {
  if(!value || typeof value!=="object" || Array.isArray(value))return false;
  const v=value as Partial<Suggestion>;
  const delivery=provider.mode==="live"
    ? v.simulation===false && v.delivery==="live"
    : v.simulation===true && (v.delivery===undefined || v.delivery==="fixture");
  return delivery && (!provider.model || v.model===provider.model)
    && v.engine===engine && v.requestId===id
    && present(v.conversation) && v.conversation!==previous?.conversation
    && present(v.model) && (!previous || v.model===previous.model)
    && present(v.text) && typeof v.shared==="boolean"
    && ((v.status==="proposed" && present(v.draft) && v.draft.length<=300)
      || ((v.status==="clarify"||v.status==="advice") && v.draft===null));
}

// This object owns one engine, target and version. Its only routes ask for advice and cancel it.
// A transport can deliver a reply after cancellation. Retire its identifier before any async call.
export class AssistConversation {
  private readonly options:Options;
  private token:string|null=null;
  private generation=0;
  private state:ChatState={phase:"idle",history:[]};

  constructor(options:Options){this.options=options}
  private publish(next:ChatState){
    this.state=next;
    this.options.change(next);
  }
  async reset(reason:"cancelled"|"idle"|"stale"|"unmount"){
    const generation=++this.generation;
    const requestId=this.token;
    this.token=null;
    if(reason==="unmount")this.state={phase:"idle",history:[]};
    else this.publish(reason==="stale"
      ?{phase:"error",history:[],message:"目标或版本已经变化，请重新点选。"}
      :{phase:reason,history:[]});
    if(!requestId)return;
    try{
      await this.options.send("assist/cancel",{requestId});
    }catch{
      if(this.generation===generation && reason!=="unmount")
        this.publish({phase:"error",history:[],message:"未收到取消回执。已忽略旧请求，未重新发送。"});
    }
  }
  updated(){
    if(this.state.draft)this.publish({...this.state,draft:undefined});
  }
  take(){
    if(!this.options.current()){void this.reset("stale");return}
    if(this.token || this.state.phase!=="proposed" || !this.state.draft)return;
    const draft=this.state.draft;
    void this.reset("idle");
    return draft;
  }
  async ask(value:string){
    const text=value.trim();
    if(this.token || !text || text.length>300)return;
    const {head,pick,engine,send,current,createId,provider={mode:"fixture"}}=this.options;
    if(!current()){void this.reset("stale");return}
    const history=this.state.history;
    const previous=history.at(-1)?.answer;
    const requestId=createId(),epoch=++this.generation;
    this.token=requestId;
    this.publish({phase:"pending",history,pendingText:text});
    try{
      const response=await send("assist",{
        engine,head,pick,text,conversation:previous?.conversation??null,requestId,
        ...(provider.mode==="live"?{delivery:"live"}:{}),
      },()=>this.token===requestId && this.generation===epoch && current());
      if(this.token!==requestId || this.generation!==epoch)return;
      this.token=null;
      if(!current()){void this.reset("stale");return}
      if(!verified(response,engine,requestId,provider,previous)){
        this.publish({phase:"error",history:[],message:"建议与当前请求不符，已清除对话。"});
        return;
      }
      this.publish({phase:response.status,history:[...history,{input:text,answer:response}],
        draft:response.draft??undefined});
      return response;
    }catch(error){
      if(this.token!==requestId || this.generation!==epoch)return;
      this.token=null;
      this.publish({phase:"error",history:[],message:error instanceof Error?error.message:"未收到建议，请重新提问。"});
    }
  }
}
