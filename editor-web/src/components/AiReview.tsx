import {useRef, useState} from "react";
import { incompleteChange, type SourceInfo } from "@/lib/ai-change";
import { ChangePanel } from "./AiChange";
import { taskNumber, type BatchView, type Hole } from "@/lib/ai-board";
import { forgetRequest, notifyBoardChange } from "@/lib/ai-session";
import {Button} from "@/components/ui/button";
import {call,acknowledge,sameView,counters,startTimer,type Controls,type Pair,type Side} from "@/lib/ai-preview";

export type Review={sourceInfo?:SourceInfo;materialChange?:"added"|"removed"|"both";materialDirection?:"added"|"removed"|"both";batch?:BatchView;historyAction?:"undo"|"redo"|"restore"|null;restore:string|null;target:Hole;after?:Hole;path:string;memberKey:string;level:string;
  addedVolumeMm3?:number;count:number;patch:string;warnings:string[];toolLengthMm:number;volume:number;measured:number;
  request?:{requestText:string};proof:{listItem?:string;listRevision?:number;taskId:string;revision:string;reportDigest:string;sceneDigest:string}};
type Props={changed?:boolean;onRecovery:()=>Promise<void>;value:Review;controls:Controls;pair:Pair;side:Side|null;onSaving:(v:boolean)=>void;fail:(e:unknown)=>void};

function BatchReport({batch:b, review:r}:{batch:BatchView; review:Review}) {
  const numbered = (id:string) => taskNumber(b.tasks, id);
  return <div className="ai-report">
    <p>{r.level&&r.level+" · "}清单修订 {b.revision} · 包含 {b.included.map(numbered).join("、")}</p>
    {b.excluded.length > 0 && <div className="ai-note">
      未处理
      {b.tasks.filter(t => b.excluded.includes(t.id)).map(t =>
        <p key={t.id}>{numbered(t.id)} · {t.intent?.requestText || t.original || "待澄清"}</p>)}
    </div>}
    {b.items.map(change => <article key={change.id} className="ai-task">
      <b>{change.ids.map(numbered).join("、")} · {change.memberKey}</b>
      <div data-ai-batch-delta={change.id}>Ø{change.before.diameterMm} → Ø{change.after.diameterMm} mm</div>
      <p>局部孔心 ({change.before.entryMm.join(", ")}) mm。成品深度 {change.before.depthMm} → {change.after.depthMm} mm。</p>
      {b.tasks.filter(t => change.ids.includes(t.id)).map(t =>
        <details key={t.id}><summary>{numbered(t.id)} · {t.intent?.requestText}</summary>
          <p>首次要求 · {t.original}</p>
          {t.messages.map((m,i) => <p key={i}>{m.origin==="proposal" ? "建议内容" : m.role === "user" ? "我" : "清单校验"} · {m.text}</p>)}
        </details>)}
    </article>)}
    <p>组合实测移除 {r.measured.toFixed(4)} mm³。请核对成员、尺寸、保留项及装配影响。</p>
    <details><summary>查看源码差异 · {r.path}</summary><pre>{r.patch}</pre></details>
  </div>;
}

export function ReviewPanel({value:r,controls:c,pair,side,onSaving,onRecovery,fail,changed}:Props){
  const move=r.historyAction==="undo"||r.historyAction==="redo";
  const label=r.historyAction==="undo"?"撤销":r.historyAction==="redo"?"重做":"恢复";
  const [saving,setSaving]=useState(false);
  const [stopping,setStopping]=useState(false);
  const committing = useRef(false);
  const partial = r.batch?.partial === true;
  const problem = !r.restore && !r.batch ? incompleteChange(r) : "";
  function settled(){
    forgetRequest();
    notifyBoardChange();
    location.reload();
  }
  async function cancelWrite(){
    setStopping(true);
    try{
      const state=await call("jobs/"+r.proof.taskId+"/cancel",{});
      if(state.status==="cancelled")settled();
    }catch(e){setStopping(false);fail(e)}
  }
  async function confirm(){
    if(problem || committing.current || changed || partial || saving || side!=="B")return;
    const engine=c.viewRef.current?.engine;
    const frame=engine?.presentedFrame;
    function current(){
      const f=engine?.presentedFrame;
      return f&&f.binding?.bindingId===pair.B.state.bindingId&&f.binding.bindingStatus==="ready"&&
        sameView(frame,f)&&c.store.gate().allowed&&c.store.reviewing&&
        c.store.state?.bindingId===pair.B.state.bindingId&&f.explode?.settled!==false;
    }
    if(!frame||!current()){fail(Error("请切回已完整呈现的候选模型"));return}
    const endConfirm=startTimer("confirm");
    committing.current=true;
    setSaving(true);onSaving(true);
    try{
      const root="previews/"+pair.id+"/";
      await acknowledge(pair,"B",frame);
      if(!current())throw new Error("画面已改变，请重新确认");
      const {receipt}=await call(root+"review-receipt",{nonce:pair.B.nonce,proof:r.proof,...counters(frame)});
      if(!current())throw new Error("候选画面发生变化，请重新确认");
      const result=await call(root+"apply",{receipt,proof:r.proof,confirm:true,key:crypto.randomUUID().replaceAll("-","")});
      if(result.status!=="applied")throw new Error("写入结果未知，请核对版本");
      endConfirm();settled();
    }catch(e){
      endConfirm(false);
      setStopping(false);fail(e);
      let state=await call("jobs/"+r.proof.taskId).catch(()=>null);
      // A missing POST response never authorizes another write. Read the
      // original job until the journal has a result or the connection is lost.
      const until=Date.now()+180000;
      while(state&&["writing","cancelling"].includes(state.status)&&Date.now()<until){
        await new Promise(resolve=>window.setTimeout(resolve,700));
        state=await call("jobs/"+r.proof.taskId).catch(()=>null);
      }
      if(state?.status==="applied"||state?.status==="cancelled"){settled();return}
      if(state?.status==="recovery_required"||!state||["writing","cancelling"].includes(state.status)){
        await onRecovery();return;
      }
      committing.current=false;
      setSaving(false);onSaving(false);
    }
  }
  return <>
    {r.batch ? <BatchReport batch={r.batch} review={r}/> :
      <h3>{r.restore?label+"至 "+r.restore:problem?"验收报告待核对":"独立验收通过 · "+r.level}</h3>}
    {r.request&&<p>{r.request.requestText}</p>}
    {problem ? <p role="alert">{problem}</p> : !r.batch&&!r.restore&&<>
      <ChangePanel evidence={r}/>
      {r.count>1&&<p>同组共 {r.count} 个成员，已核对其余成员。</p>}
      {r.sourceInfo?.operation==="setDiameter"&&Number.isFinite(r.toolLengthMm)&&
        <p>刀具长 {r.toolLengthMm} mm。成品深度以实体实测为准。</p>}
    </>}
    {r.warnings.map(w=><p key={w} className="ai-note">{w}</p>)}
    <p>版本摘要 {r.proof.revision.slice(7,19)} · 报告 {r.proof.reportDigest.slice(0,12)}</p>
    {(problem||changed)&&!saving ? null : partial ? <p className="ai-note">只能检查。请返回清单解决未完成项，再重建完整候选。</p> : <>
    <p>{side==="B"?move?"确认后将移动版本指针，已有版本保留。":"确认后将保存模型并创建一个可恢复的版本。":"请先查看 B 侧完整候选。"}</p>
    <Button data-ai-apply disabled={side!=="B"||saving} onClick={confirm}>
      {saving?"写入后复验中…":r.restore?"确认"+label:r.batch?"确认应用整个批次":"确认应用"}
    </Button>
    {saving&&<Button variant="outline" className="ml-2" disabled={stopping} onClick={cancelWrite}>
      {stopping?"核对取消状态…":"请求取消写入"}
    </Button>}
    </>}
  </>;
}
