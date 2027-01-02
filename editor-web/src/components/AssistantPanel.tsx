import {useEffect,useLayoutEffect,useRef,useState} from "react";
import {Button} from "@/components/ui/button";
import {call,type Controls} from "@/lib/ai-preview";
import type {Head} from "@/lib/ai-history";
import type {AiPick} from "@/lib/ai-contract";
import {AssistConversation,type Provider,type ChatState} from "@/lib/ai-assistant";

type Props={
  input:string;
  onBusy:(value:boolean)=>void;
  add:(draft:string,original:string,active:()=>boolean)=>Promise<boolean>;
  provider:Provider;
  head:Head;
  pick:AiPick;
  store:Controls["store"];
  viewRef:Controls["viewRef"];
  locked:boolean;
};
const statusNames={proposed:"修改建议",clarify:"请补充",advice:"设计提示"};

export function AssistantPanel({provider,head,pick,store,viewRef,input,add,onBusy,locked}:Props){
  const live=provider.mode==="live";
  const alive=useRef(true);
  const waiting=useRef(false);
  const cycle=useRef(0);
  const latest=useRef({input,locked});
  latest.current={input,locked};
  const [state,setState]=useState<ChatState>({phase:"idle",history:[]});
  const scroll=useRef<HTMLDivElement|null>(null);
  const [epoch]=useState(store.invalidation);
  function current(){
    const gate=store.gate();
    return store.invalidation===epoch && gate.allowed && !store.reviewing && !!pick.bindingId
      && gate.state.bindingId===pick.bindingId && viewRef.current?.engine.currentBindingId===pick.bindingId;
  }
  const [dialog]=useState(()=>new AssistConversation({
    engine:"codex",provider,head,pick,current,send:call,createId:()=>crypto.randomUUID().replaceAll("-",""),
    change:setState,
  }));
  useLayoutEffect(()=>{
    alive.current=true;
    const invalidate=()=>{cycle.current++;waiting.current=false;onBusy(false);void dialog.reset("stale")};
    const check=()=>{if(!current())invalidate()};
    const stop=store.subscribe(check);
    const retire=()=>{alive.current=false;void dialog.reset("unmount");onBusy(false)};
    const hidden=invalidate;
    window.addEventListener("pagehide",hidden);
    return ()=>{stop();window.removeEventListener("pagehide",hidden);retire()};
  },[store,dialog]);
  useEffect(()=>{
    if(scroll.current)scroll.current.scrollTop=scroll.current.scrollHeight;
  },[state.history,state.phase]);
  const pending=state.phase==="pending";
  const last=state.history.at(-1)?.answer;
  const unavailable=locked||!current();
  async function suggest(){
    if(waiting.current||unavailable||!input.trim())return;
    const sequence=++cycle.current;
    waiting.current=true;
    onBusy(true);
    try{
      const answer=await dialog.ask(input);
      // This click owns exactly one verified reply. Rendering history never edits a list.
      const active=()=>alive.current && sequence===cycle.current && current() && latest.current.input===input;
      if(!active()||latest.current.locked||answer?.status!=="proposed"||!answer.draft)return;
      if(await add(answer.draft,input,active) && alive.current)void dialog.reset("idle");
    }finally{
      if(sequence===cycle.current){waiting.current=false;if(alive.current)onBusy(false)}
    }
  }
  return <div className="ai-assist" data-ai-assist={state.phase} data-ai-delivery={provider.mode}>
    <div className="ai-assist-heading"><b>{live?"Codex":"Codex · 离线模拟"}</b>
      {!pending&&(state.history.length>0||state.message)&&<button type="button" data-ai-assist-clear
        onClick={()=>{void dialog.reset("idle")}}>清空对话</button>}
    </div>
    <div ref={scroll} className="ai-assist-log" data-ai-assist-log role="log" aria-label="Codex 建议对话">
      {state.history.map(({input:asked,answer},i)=><div key={answer.requestId}>
        <p className="ai-assist-asked">{asked}</p>
        <div className="ai-assist-reply">
          <small>{statusNames[answer.status]} · {answer.model}{answer.simulation?"（模拟）":""}</small>
          <p data-ai-assist-answer={i===state.history.length-1?answer.status:undefined}>{answer.text}</p>
        </div>
      </div>)}
      {pending&&<p role="status" data-ai-assist-pending>{live?"正在等待 Codex 建议…":"正在模拟处理，可随时取消。"}</p>}
    </div>
    {state.phase==="cancelled"&&<p role="status">已取消本次建议，对话已清空。{live&&"已发出的请求仍可能计入用量。"}</p>}
    {state.message&&<p data-ai-assist-error role="alert">{state.message}</p>}
    {last?.shared&&!pending&&<p className="ai-note" data-ai-assist-shared>参数可能共用，请核对受影响的成员。</p>}
    {state.draft&&<p data-ai-assist-draft>建议内容 · {state.draft}</p>}
    {live&&<p className="ai-note" id="ai-send-scope" data-ai-send-scope>
      使用已有的 ChatGPT 登录，向 Codex（{provider.model}）发送要求、所选孔径、孔深、共享标记及最近 6 条用户消息。工程文件和截图留在本机，可能消耗订阅额度。
    </p>}
    <div className="ai-actions">
      {pending?<Button type="button" size="sm" variant="outline" data-ai-assist-cancel
        onClick={()=>{cycle.current++;waiting.current=false;onBusy(false);void dialog.reset("cancelled")}}>取消建议</Button>:
        <Button type="button" size="sm" data-ai-assist-request aria-describedby={live?"ai-send-scope":undefined} disabled={unavailable||!input.trim()}
          onClick={suggest}>获取建议并加入清单</Button>}
      <small>预览并确认后才会保存。</small>
    </div>
  </div>;
}
