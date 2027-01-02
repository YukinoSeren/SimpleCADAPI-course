import {useEffect,useRef,useState} from "react";
import { AssistantPanel } from "./AssistantPanel";
import { providerFor,type Agents } from "@/lib/ai-assistant";
import { Button } from "@/components/ui/button";
import {call,loadPair,present,ApiError,sameView,acknowledge,startTimer,type Controls,type Pair,type Side} from "@/lib/ai-preview";
import {toPick,type AiPick} from "@/lib/ai-contract";
import type {InspectionHit} from "@/lib/inspection-contracts";
import { ReviewPanel, type Review } from "./AiReview";
import { AiBoard } from "./AiBoard";
import { useLocalBoard } from "./useLocalBoard";
import { bindReview, type Board, type Edit, type Target } from "@/lib/ai-board";
import { forgetRequest, pendingRequest, rememberRequest } from "@/lib/ai-session";
import { SourceDetails } from "./AiChange";
import { LocalAxes } from "./LocalAxes";
import { DimensionComposer } from "./DimensionComposer";
import { HistoryPanel, HistoryComparison, VersionNotesPanel } from "./AiHistory";
import { useVersionNotes, type NotesContext } from "./useVersionNotes";
import type { Catalogue,Head } from "@/lib/ai-history";
import "./ai-edit.css";

type Props=Controls & NotesContext & {onTransition?:(active:boolean)=>void;highlight:(h:InspectionHit|null)=>void};

type Diagnostics={issues:string[];versions:{versionId:string;available:boolean;issues:string[]}[]};

type Item={hit:InspectionHit;pick:AiPick;target:Target};
type Capabilities = {agents?:Agents;ready?:boolean;batchEnabled?:boolean;features?:string[];bindingId?:string;modelRevision?:string};
function describe(t:Target) {
  return t.kind==="plate"?"板厚 "+t.thicknessMm+" mm":"Ø"+t.diameterMm+" mm　深 "+t.depthMm+" mm";
}
type Job={id:string;sequence:number;status:string;message:string;preview?:string};
type Draft={id:string;text:string;pick:AiPick;head:Head};
const newKey=()=>crypto.randomUUID().replaceAll("-","");
const sameHole=(a:Item,b:Item)=>a.pick.bindingId===b.pick.bindingId &&
  a.pick.occurrenceKey===b.pick.occurrenceKey && a.target.wallToken===b.target.wallToken;
const pause=()=>new Promise(done=>window.setTimeout(done,400));

function Elapsed(){
  const [seconds,setSeconds]=useState(0);
  useEffect(()=>{
    const start=performance.now();
    const timer=window.setInterval(()=>setSeconds(Math.floor((performance.now()-start)/1000)),1000);
    return ()=>window.clearInterval(timer);
  },[]);
  return <small role="timer" aria-live="off">　已等待 {seconds} 秒</small>;
}

export function AiEdit(c:Props){
  const [pair,setPair]=useState<Pair|null>(null);
  const [side,setSide]=useState<Side|null>(null);
  const [switching,setSwitching]=useState(false);
  const [review,setReview]=useState<Review|null>(null);
  const [catalogue,setCatalogue]=useState<Catalogue>();
  const [lab,setLab]=useState("");
  const [config,setConfig]=useState<Capabilities>({});
  const [asking,setAsking]=useState(false);
  const [selection,setSelection]=useState(0);
  const refreshSeq=useRef(0);
  const depth=config.features?.includes("setDepth");
  const thickness=config.features?.includes("setThickness");

  const batchEnabled=config.batchEnabled!==false;
  const [selecting,setSelecting]=useState(false);
  const [choices,setChoices]=useState<Item[]>([]);
  const [item,setItem]=useState<Item|null>(null);
  const [basket,setBasket]=useState<Item[]>([]);
  const [multiText,setMultiText]=useState("");
  const [resumeKey,setResumeKey]=useState(pendingRequest);
  const [text,setText]=useState("");
  const [origin,setOrigin]=useState("");
  const main=useRef<HTMLElement|null>(null);
  const [error,setError]=useState("");
  const [info,setInfo]=useState("");
  const request=useRef<string|null>(null);
  const [diagnostics,setDiagnostics]=useState<Diagnostics>();
  const [revoking,setRevoking]=useState(false);
  const [busy,setBusy]=useState(false);
  const [saving,setSaving]=useState(false);
  const [drafts,setDrafts]=useState<Draft[]>([]);
  const generation=useRef(0),pickSeq=useRef(0),switchSeq=useRef(0);
  const latest=useRef(c); latest.current=c;
  const head=catalogue?.head;
  const ready=!!head&&config.ready!==false;
  const provider=ready ? providerFor(config.agents,"codex") : undefined;
  const local = useLocalBoard(head, busy || !!pair || saving || !!resumeKey);
  const {board} = local;
  const notes=useVersionNotes(c,head,config,busy||!!pair||saving);
  const notesBlocked=notes.dirty||notes.typing||!!c.recordBusy;
  const unsaved=useRef(false);
  unsaved.current=notesBlocked;
  const focused = board?.items.find(t=>t.id===local.active);
  // A row carries a historical pick, never a display hit. Only the current
  // live pick may be highlighted, and never alongside a different task.
  useEffect(()=>{
    const matches = !focused || (!focused.stale && !!item &&
      focused.pick.bindingId===item.pick.bindingId &&
      focused.pick.occurrenceKey===item.pick.occurrenceKey &&
      focused.target.wallToken===item.target.wallToken);
    c.highlight(selecting && matches && item ? item.hit : null);
  },[focused, selecting, item, c.highlight]);
  const choiceOpen=useRef(false);
  choiceOpen.current=choices.length>1;
  function release(){
    request.current=null;
    setResumeKey(undefined);
    forgetRequest();
  }
  function fail(e:unknown){setError(e instanceof Error?e.message:String(e));setInfo("")}
  async function sync(){
    const seq=++refreshSeq.current;
    const config=await call("capabilities");
    if(seq!==refreshSeq.current)return;
    setConfig(config);
    if(config.readOnly&&config.pair){setLab(config.pair);return}
    if(config.readOnly){
      const diagnostics=await call("versions");
      if(seq===refreshSeq.current){setCatalogue(undefined);setDiagnostics(diagnostics)}
      return;
    }
    const versions=await call("versions");
    if(seq!==refreshSeq.current)return;
    if(!versions.readOnly&&config.head&&(
      config.head.versionId!==versions.head.versionId||config.head.headGeneration!==versions.head.headGeneration
      ||config.head.manifestDigest!==versions.head.manifestDigest)){
      setCatalogue(undefined);setDiagnostics({versions:[],issues:["读取历史时版本已变化，请刷新页面并重新核对。"]});return;
    }
    if(versions.readOnly){setCatalogue(undefined);setDiagnostics(versions);return}
    if(head&&(head.versionId!==versions.head.versionId||head.headGeneration!==versions.head.headGeneration
      ||head.manifestDigest!==versions.head.manifestDigest)){
      pickSeq.current++;c.tools.stop();choose(null);setChoices([]);setBasket([]);
      setCatalogue(undefined);setDiagnostics({versions:[],issues:["版本已经变化，旧目标已作废。请刷新页面，再重新拾取。"]});return;
    }
    setCatalogue(versions);
    const drafts=await call("drafts");
    if(seq===refreshSeq.current)setDrafts(drafts.items);
  }
  useEffect(()=>{
    if(!pendingRequest)forgetRequest();
    void sync().catch(fail);
    return ()=>{generation.current++;pickSeq.current++;switchSeq.current++;refreshSeq.current++;latest.current.onTransition?.(false)};

  },[]);
  function choose(v:Item|null){
    setSelection(n=>n+1);setAsking(false);
    if(!v)c.highlight(null);
    setItem(v);setError("");
  }
  async function pick(e:PointerEvent){
    const view=c.viewRef.current;
    if(!view||!c.store.gate().allowed||c.store.reviewing||!head)return;
    const seq=++pickSeq.current;
    const resolved=startTimer("resolve");
    local.select(null);
    const frame=view.engine.presentedFrame;
    const hits=view.pickMeasurementCandidates(e).flatMap(a=>a.hit?[a.hit]:[]);
    const seen=new Set<string>();
    const options=hits.filter(h=>{
      const id=h.occurrenceKey+":"+h.topologyToken;
      if(seen.has(id)||h.bindingId!==frame?.binding?.bindingId||!toPick(h))return false;
      seen.add(id);return true;
    }).sort((a,b)=>Number(b.kind==="edge")-Number(a.kind==="edge"));
    setChoices([]);choose(null);setInfo("正在核对原生实体…");
    if(options.length>8){
      resolved(false);setInfo("命中项过多，无法完整核对。请放大后重新点选孔口或孔壁。");return;
    }
    const reasons=new Set<string>();
    const results=await Promise.all(options.map(async hit=>{
      const value=toPick(hit)!;
      try{return {hit,pick:value,target:await call("targets/resolve",{head,pick:value})} as Item}
      catch(error){
        if(error instanceof ApiError&&error.unsupported){
          const reason=error.message.slice("unsupported_feature:".length).trim();
          if(reason)reasons.add(reason);
          return null;
        }
        if(error instanceof ApiError)throw error;
        throw new Error("有命中项未能核实，请重新点选。");
      }
    })).catch(error=>{
      if(seq===pickSeq.current)fail(error);
      return null;
    });
    if(!results||seq!==pickSeq.current||c.tools.active!=="ai"||frame?.binding?.bindingId!==c.store.state?.bindingId){
      resolved(false);return;
    }
    if(!sameView(frame,view.engine.presentedFrame)||!c.store.gate().allowed||c.store.reviewing){
      resolved(false);fail(new Error("拾取画面已改变，请重新点选。"));return;
    }
    const list=results.filter((v):v is Item=>!!v).filter((v,i,a)=>a.findIndex(t=>t.hit.occurrenceKey===v.hit.occurrenceKey&&t.target.wallToken===v.target.wallToken)===i);
    resolved(list.length===1);setInfo("");setChoices(list);
    if(list.length===1)choose(list[0]);
    else if(list.length)setInfo("有多个可见目标，请核对尺寸并选定其中一个。");
    else setError((reasons.size?[...reasons].join("。")+"。":"")+
      (thickness?"请点板上平底盲孔的圆边或孔壁。":"请移开遮挡件，点选平底盲孔的圆边或孔壁。"));
  }
  function start(){
    setError("");setInfo("");setChoices([]);choose(null);
    c.tools.activateAi({onEnter(){setSelecting(true)},click:e=>{void pick(e).catch(fail)},
      cancelChoices(){
        if(!choiceOpen.current)return false;
        pickSeq.current++;choose(null);setChoices([]);setInfo("");return true;
      },
      onExit(){pickSeq.current++;setSelecting(false);c.highlight(null);setChoices([])}});
  }
  async function show(value:Pair,next:Side|null,initial=false){
    const rendered=startTimer(!next?"return-frame":initial?"first-frame":"switch-frame");
    const settled=startTimer(!next?"return":initial?"first-view":"switch");
    const seq=++switchSeq.current;
    setSwitching(true);
    latest.current.onTransition?.(true);
    setSide(null);setError("");
    try{
      if(next&&value.B.nonce){
        value.challenge=undefined;
        const view=await call("previews/"+value.id+"/begin-view",{side:next,sequence:seq});
        if(seq!==switchSeq.current)return;
        value.challenge=view.challenge;
      }
      const frame=await present(latest.current,value,next);
      if(seq!==switchSeq.current)return;
      rendered();
      if(next&&value.B.nonce)await acknowledge(value,next,frame);
      if(seq===switchSeq.current){
        settled();setSide(next);
        if(!next){setPair(null);setReview(null)}
        return true;
      }
    }catch(e){if(seq===switchSeq.current)fail(e)}
    finally{
      rendered(false);settled(false);
      if(seq===switchSeq.current){
        setSwitching(false);
        latest.current.onTransition?.(false);
      }
    }
  }
  async function openLab(){
    try{
      const value=await loadPair(lab,c.store);
      setPair(value);await show(value,"A");
    }catch(e){fail(e)}
  }
  async function run(restore?:string,action:"undo"|"redo"|"restore"="restore",kind:"single"|"batch"|"resume"="single"){
    const resume=kind==="resume";
    if(!head||busy||request.current||local.pending||!!resumeKey!==resume)return;
    if(kind==="single"&&!item&&!restore)return;
    if(notesBlocked){fail(Error("请先处理待保存的普通批注，再预览修改。"));return}
    const queued=kind==="batch" && board?.items.length===1 && board.items[0].single ? board.items[0] : undefined;
    if(kind==="batch"&&(!batchEnabled||!board||local.locked||(queued?queued.stale:!board.graph.included.length)))return;
    const key=request.current=resumeKey??newKey();
    rememberRequest(key);
    const seq=++generation.current;
    const endTask=startTimer(resume?"resume":"preview");
    pickSeq.current++;c.tools.stop();c.highlight(null);
    setChoices([]);setBusy(true);setError("");setInfo(resume?"正在核对原请求…":"正在创建任务…");
    try{
      let state:Job;
      try{
        state=resume?await call("requests/status",{key})
          :queued?await call("submit",{head,id:queued.id,revision:board!.revision,key})
          :kind==="batch"?await call("batches/submit",{head, revision:board!.revision, key})
          :restore?await call(action+"/preview",{version:restore,head,key})
          :await call("submit",{head,pick:item!.pick,text,key});
      }catch(e){
        if(seq!==generation.current)return;
        if(resume)throw e;
        if(e instanceof ApiError&&e.status>=400&&e.status<500){
          release();
          if(e.status===409)await sync().catch(()=>{});
          throw e;
        }
        // Resolve a lost response by its original key. Never send a second job.
        const received=await call("requests/status",{key});
        if(!received.id)throw new ApiError(0,"transport","提交结果未知，请核对上次任务。");
        state=received;
      }
      if(seq!==generation.current)return;
      if(resume && ["blocked","cancelled","interrupted","applied"].includes(state.status)){
        release();await sync();setInfo(state.message || "上一任务已结束，请查看版本记录。");return;
      }
      const jobId=state.id;
      if(!jobId)throw new Error("无法识别任务，请核对任务状态");
      let lastSequence=0;
      let reopened=false;
      while(seq===generation.current){
        if(state.id!==jobId||!Number.isSafeInteger(state.sequence)||state.sequence<1){
          throw new Error("任务身份或事件序号异常");
        }
        if(state.sequence<=lastSequence){
          // Poll only the originally accepted job. Late snapshots cannot advance the view.
          await pause();
          if(seq!==generation.current)return;
          state=await call("jobs/"+jobId);
          continue;
        }
        lastSequence=state.sequence;
        setInfo(state.message);
        if(state.status==="ready"&&state.preview){
          if(resume&&!reopened){
            const fresh:Job=await call("jobs/"+jobId+"/reopen",{});
            if(seq!==generation.current)return;
            if(fresh.id!==jobId||fresh.status!=="ready"||!fresh.preview||fresh.preview===state.preview
              ||!Number.isSafeInteger(fresh.sequence)||fresh.sequence<lastSequence)
              throw new Error("恢复的预览与原任务不符，请核对任务记录。");
            reopened=true;
            state=fresh;
          }
          const token=state.preview!;
          setInfo("正在载入前后模型和独立验收报告…");
          const [value,report]=await Promise.all([loadPair(token,c.store),call("previews/"+token+"/review")]);
          if(seq!==generation.current)return;
          if(report.proof.taskId!==jobId||report.proof.sceneDigest!==value.B.digest)throw new Error("报告与模型不一致");
          if(!report.proof.head || report.proof.head.versionId!==head.versionId
            || report.proof.head.headGeneration!==head.headGeneration
            || report.proof.head.manifestDigest!==head.manifestDigest)throw new Error("报告与当前版本不一致");
          if(!resume&&((report.restore??undefined)!==restore || (restore&&report.historyAction!==action)))
            throw new Error("历史目标或操作与当前请求不一致");
          if(report.proof.listItem!==undefined || queued){
            const current:Board=resume ? await call("board") : board!;
            if(seq!==generation.current)return;
            const row=current.items[0];
            if((!resume&&!queued)||report.batch||report.restore||current.items.length!==1||row.stale||!row.single
              ||report.proof.listItem!==row.id||report.proof.listRevision!==current.revision
              ||report.request?.operation!==row.single.operation||report.request?.requestText!==row.single.requestText
              ||report.target?.wallToken!==row.target.wallToken||report.target?.occurrenceKey!==row.pick.occurrenceKey)
              throw new Error("单项预览与清单不符，请重新核对。");
          }
          if((!resume && !!report.batch!==(kind==="batch"&&!queued)) || !!report.proof.batchDigest!==!!report.batch)throw new Error("预览类型不符");
          if(report.batch){
            if(report.proof.partial!==report.batch.partial
              ||report.proof.batchRevision!==report.batch.revision
              ||!report.proof.batchDigest) throw new Error("批次凭据与报告不符");
            const current:Board=resume ? await call("board") : board!;
            if(seq!==generation.current)return;
            report.batch=bindReview(current,report.batch);
          }
          if(!report.batch?.partial&&!value.B.nonce)throw new Error("缺少预览身份");
          if(unsaved.current)throw new Error("普通批注有变化，请保存后再预览。");
          setReview(report);setPair(value);setInfo("");
          if(await show(value,"B",true)&&seq===generation.current)endTask();
          return;
        }
        if(["cancelled","blocked"].includes(state.status)){release();throw new Error(state.message)}
        if(!["queued","running"].includes(state.status))throw new Error("请核对任务状态");
        await pause();
        if(seq!==generation.current)return;
        state=await call("jobs/"+jobId);
      }
    }catch(e){
      if(seq!==generation.current)return;
      if(request.current&&e instanceof ApiError&&e.status===0){
        // Lost network acknowledgment. Keep the same page and job, never issue another submit.
        setResumeKey(key);request.current=null;
        fail(new Error(e.message+" 已保留原请求，请恢复连接后核对。"));return;
      }
      if(request.current && resume) {
        request.current=null;
        setInfo("");fail(e);
        return;
      }
      if(request.current){
        const cancelSeq=generation.current+1;
        await discard();
        if(generation.current===cancelSeq&&!request.current)fail(e);
        return;
      }
      fail(e);
    }finally{endTask(false);if(seq===generation.current)setBusy(false)}
  }
  async function discard(){
    if(revoking||saving)return;
    const seq=++generation.current;
    ++switchSeq.current;pickSeq.current++;
    const endCancel=startTimer("cancel");
    setRevoking(true);setBusy(true);setSide(null);setInfo("正在核对取消结果…");setError("");
    try{
      const key=request.current??resumeKey;
      if(key){
        const state=await call("requests/cancel",{key}).catch(()=>call("requests/cancel",{key}));
        if(state.status!=="cancelled")throw new Error("任务尚未撤销");
      }
      if(seq!==generation.current)return;
      release();
      if(pair&&!await show(pair,null)){
        setBusy(false);fail(Error("已撤回候选，当前视图未能复原，请刷新页面。"));return;
      }
      endCancel();setBusy(false);setInfo("已取消，样件未修改。");
    }catch{
      if(seq===generation.current){
        if(!pair&&request.current){setResumeKey(request.current);request.current=null;setBusy(false)}
        fail(new Error("未能确认取消，请重试并核对任务和版本。"));
      }
    }finally{
      endCancel(false);
      if(seq===generation.current){
        setRevoking(false);setSwitching(false);latest.current.onTransition?.(false);
      }
    }
  }
  async function recovery(){
    ++generation.current;++switchSeq.current;pickSeq.current++;
    setSwitching(false);latest.current.onTransition?.(false);
    request.current=null;setPair(null);setReview(null);setBusy(false);setCatalogue(undefined);
    setDiagnostics({versions:[],issues:["事务状态未确认，请保留现场并核对版本记录。"]});
    try{
      const versions=await call("versions");
      if(versions.readOnly)setDiagnostics(versions);
      else setDiagnostics({versions:[],issues:["应答中断，当前登记版本为 "+versions.head.versionId+"。请重新打开并核对后再操作。"]});
    }catch(e){fail(e)}
  }
  async function removeDraft(id:string){
    try{
      const data=await call("drafts/remove",{id});
      setDrafts(data.items);setInfo("已移除本地草稿。");
    }catch(e){fail(e)}
  }
  async function edit(action:Edit,activeRequest?:()=>boolean){
    setInfo("");setError("");
    try {
      if(!await local.edit(action,activeRequest))return false;
      if(action.op==="add"||action.op==="addMany"){
        setInfo("已加入清单，预览并确认后才会保存。");
        if(action.op==="add" && (!activeRequest||activeRequest())){
          setText("");setOrigin("");
        }
        window.requestAnimationFrame(()=>main.current?.querySelector("[data-ai-board]")?.scrollIntoView({block:"nearest"}));
        if(action.op==="addMany"){setBasket([]);setMultiText("")}
      }
      if(action.op==="choose")setInfo("已更新清单，模型未修改。请预览并核对尺寸。");
      return true;
    } catch(e){fail(e);return false}
  }
  function reuse(value:string,label:string){
    if(c.blocked||busy||pair||notes.typing||local.pending||resumeKey)return;
    if(text.trim()&&text!==value&&!window.confirm("替换尚未提交的修改要求？"))return;
    local.select(null);
    if(c.tools.active==="ai")c.tools.stop();
    start();setText(value);setOrigin(label);
    setInfo("已取回文字。请重新点选模型并核对要求。");
    main.current?.scrollTo({top:0});
  }
  const staged = item && basket.some(t=>sameHole(t,item));
  const plate=item?.target.kind==="plate";
  const canStage=!plate&&batchEnabled;
  return <aside className="ai-editor" data-ai-panel onKeyDown={e=>{
    if(e.key==="Escape"&&!e.nativeEvent.isComposing&&e.target instanceof HTMLTextAreaElement){
      e.preventDefault();e.stopPropagation();e.target.blur();
    }
  }}>
    <header><span>AI 几何修改</span><small>{lab?"只读实验":head?.versionId??"连接中"}</small></header>
    {review?.batch && (review.batch.partial ?
      <div className="ai-banner" data-ai-partial role="status">
        部分预览 · 已覆盖 {review.batch.included.length}/{review.batch.tasks.length}，{review.batch.excluded.length} 项待解决
      </div> :
      <div className="ai-banner ai-complete" data-ai-final role="status">
        最终预览 · {head?.versionId} · {review.batch.included.length} 项合为一个版本
      </div>)}
    <main ref={main}>
      {diagnostics?<section data-ai-readonly>
        <h3>版本历史 · 只读核查</h3>
        {diagnostics.issues.map((message,i)=><p role="alert" key={i}>{message}</p>)}
        {diagnostics.versions.map(v=><p key={v.versionId}>{v.versionId} · {v.available?"快照完整":v.issues.join("、")}</p>)}
        <p>已停止写入。请保留样件和历史库，核查原因后重新打开。</p>
      </section>:<>
      {resumeKey&&!busy&&!pair&&<section data-ai-recover>
        <h3>上次任务尚未核对</h3>
        <p>只查询原请求，未重新提交。恢复候选时需重新审阅。</p>
        {(!head||local.pending)&&!error&&<p role="status">正在核对当前版本与清单…</p>}
        {notesBlocked&&<p>请先完成当前批注操作。</p>}
        <div className="ai-actions">
          <Button size="sm" data-ai-reconnect disabled={!head||local.pending||notesBlocked} onClick={()=>run(undefined,"restore","resume")}>核对上次任务</Button>
          <Button size="sm" variant="outline" data-ai-abandon onClick={discard}>取消上次任务</Button>
        </div>
      </section>}
      {!pair&&!busy&&!resumeKey&&<>
        <Button data-ai-open disabled={c.blocked||notes.typing||(!lab&&!head)} variant={selecting?"default":"outline"}
          onClick={()=>lab?openLab():selecting?c.tools.stop():start()}>{lab?"打开原生对照":selecting?"退出拾取":"AI 修改"}</Button>
        <p>{lab?"同视口切换原生几何，可继续测量和剖切。":
          (selecting?"":"点“AI 修改”，再")+"点选可见的孔口圆边或孔壁"+(thickness?"。改板件或新增孔时，先点一个孔作基准。":"。如有遮挡，先移开上方零件。")}</p>
      </>}
      {choices.length>1&&choices.map((v,i)=><Button key={v.hit.occurrenceKey+v.target.wallToken} data-ai-candidate={i}
        aria-pressed={v===item} className="ai-choice" onClick={()=>choose(v)} variant={v===item?"default":"outline"}>
        {v.target.definitionId} · {describe(v.target)} {v.target.kind!=="plate"&&"("+v.target.entryMm.join(", ")+")"}</Button>)}
      {!lab&&!pair&&!busy&&!resumeKey&&basket.length>0&&<section data-ai-basket>
        <h3>多选 · {basket.length}/4</h3>
        {basket.map((t,i)=><div className="ai-version" key={t.pick.occurrenceKey+t.target.wallToken}>
          <div>Ø{t.target.diameterMm} · ({t.target.entryMm.join(", ")}) mm</div>
          <Button data-ai-unpick={i} size="sm" variant="outline" disabled={local.pending}
            onClick={()=>setBasket(basket.filter(v=>v!==t))}>移出</Button>
        </div>)}
        <p>继续点孔并追加。多选可暂存为空草稿，也可填写共同要求，加入后逐项改写。</p>
        {basket.length>1&&<label>各孔分别执行的要求
          <textarea data-ai-many-text value={multiText} disabled={local.pending} maxLength={300}
            onChange={e=>setMultiText(e.target.value)} placeholder="留空则逐项澄清"/>
        </label>}
        {basket.length>1&&<Button data-ai-add-many disabled={local.locked}
          onClick={()=>edit({op:"addMany",picks:basket.map(t=>t.pick),text:multiText})}>
          将 {basket.length} 孔加入清单
        </Button>}
      </section>}
      {!lab&&!pair&&item&&<section>
        <h3>{plate?"所选板件":"所选盲孔"} · {item.target.definitionId}</h3>
        <strong data-ai-target>{describe(item.target)}</strong>
        {!plate&&<p>局部孔心 ({item.target.entryMm.join(", ")}) mm</p>}
        {!plate&&item.pick.bindingId&&!busy&&config.features?.some(k=>["moveBore","addBlindBore","addCornerFillet"].includes(k))&&
          <LocalAxes key={item.pick.occurrenceKey+item.target.wallToken} viewRef={c.viewRef} nodeId={item.hit.nodeId}
            bindingId={item.pick.bindingId} center={item.target.entryMm}/>}
        {item.target.sourceInfo&&<SourceDetails info={item.target.sourceInfo}/>}
        {!busy&&<p>{selecting?"再次点选模型可更换目标。":"如需更换目标，请重新进入 AI 修改。"}</p>}
        {origin&&<p data-ai-origin>草稿来源 · {origin}。当前定位以本次点选为准。</p>}
        {!busy&&!asking&&config.features&&<DimensionComposer key={item.pick.occurrenceKey+":"+item.target.wallToken}
          features={config.features} value={text} fill={s=>{setText(s);setOrigin("");setError("");setInfo("已填入要求，可继续编辑。")}}/>}
        <label>修改要求
          <textarea data-ai-text value={text} disabled={busy||asking||local.pending} maxLength={300}
            onChange={e=>{setText(e.target.value);setOrigin("");setInfo("");setError("")}}
            placeholder={plate?"例如，加厚 2 毫米":depth?"例如，直径改到 8 毫米，孔深不变，只改这个孔":"例如，直径改到 8 mm，孔深不变，只改这个孔。"}/>
        </label>
        {!busy&&canStage&&head&&!resumeKey&&(provider&&board?
          <AssistantPanel key={JSON.stringify([provider.mode,provider.model,c.notebook,config.modelRevision,config.bindingId,
            head.versionId,head.headGeneration,head.manifestDigest,item.pick,selection,board.revision])}
            provider={provider} head={head} pick={item.pick} store={c.store} viewRef={c.viewRef}
            locked={local.locked||notesBlocked||c.blocked} input={text} onBusy={setAsking}
            add={(draft,original,active)=>edit({op:"add",pick:item.pick,text:draft,original},active)}/>
          :!provider&&<small data-ai-offline>Codex 未启用，可直接填写尺寸加入清单。</small>)}
        {!busy&&<div className="ai-actions">
          {canStage&&<Button data-ai-draft variant={provider?"outline":"default"} disabled={asking||local.locked||notesBlocked}
            onClick={()=>edit({op:"add",pick:item.pick,text})}>{text.trim()?"直接加入清单":"暂存到清单"}</Button>}
          <Button data-ai-submit variant={canStage?"outline":"default"} disabled={asking||!text.trim()||local.pending||!!resumeKey||notesBlocked}
            onClick={()=>run()}>立即预览</Button>
          {canStage&&<Button data-ai-append size="sm" variant="ghost" disabled={asking||!!staged||basket.length===4||local.locked}
            onClick={()=>setBasket([...basket,item])}>{staged?"已追加":"追加到多选"}</Button>}
        </div>}
      </section>}
      {!pair&&!busy&&head&&<VersionNotesPanel notes={notes} version={head.versionId}/>}
      {pair&&<section>
        <div className="ai-actions">{(["A","B"] as const).map(s=><Button key={s} data-ai-side={s} aria-pressed={side===s} disabled={saving||busy||revoking||switching}
          variant={side===s?"default":"outline"} onClick={()=>show(pair,s)}>{s==="A"?"A 修改前":"B 修改后"}</Button>)}</div>
        {switching&&<p role="status" data-ai-switching>正在切换模型，画面就绪后可测量。</p>}
        {(review?.batch||review?.proof.listItem) && local.changed && !saving && <p className="ai-note" role="alert">其他页面已修改清单或版本，请放弃预览后重新核对。</p>}
        {review?.restore&&catalogue&&<HistoryComparison catalogue={catalogue} version={review.restore} book={notes.book}/>}
        {review&&<ReviewPanel value={review} controls={c} pair={pair} side={side} changed={!!(review.batch||review.proof.listItem) && local.changed} onSaving={setSaving} onRecovery={recovery} fail={fail}/>}
      </section>}
      {info&&<p data-ai-status role="status">{info}</p>}
      {busy&&!revoking&&<Elapsed/>}
      {error&&<p role="alert" data-ai-error>{error}</p>}
      {error&&!head&&!lab&&!busy&&<Button size="sm" variant="outline" data-ai-retry-sync
        onClick={()=>{setError("");return sync().catch(fail)}}>重新读取版本</Button>}
      {(busy||pair)&&<Button data-ai-cancel variant="outline" disabled={saving||revoking} onClick={discard}>{pair?"放弃预览":"取消任务"}</Button>}
      {!lab&&head&&!busy&&!pair&&<>
        {(local.problem||local.changed)&&<div role="alert" className="ai-note">
          <p>{local.problem||"其他页面已更新任务或版本，请重新核对清单。"}</p>
          <Button data-ai-refresh variant="outline" size="sm" disabled={local.pending}
            onClick={()=>sync().catch(fail)}>重新核对</Button>
        </div>}
        {board&&<AiBoard versions={catalogue?.versions} board={board} drafts={local.drafts} draft={local.draft} active={local.active}
          select={local.select} current={item??undefined} onArchive={()=>{
            pickSeq.current++;local.select(null);
            if(c.tools.active==="ai")c.tools.stop();
            choose(null);
          }}
          reuse={reuse} locked={local.locked||!batchEnabled} edit={edit} submit={()=>run(undefined,"restore","batch")}/>}
      </>}
      {!pair&&!busy&&drafts.length>0&&<section><h3>旧版本地草稿</h3>{drafts.map(d=><div className="ai-version" key={d.id}><div><button className="ai-draft" onClick={()=>{
        start();setText(d.text);setInfo("已取回原文，请重新点选要修改的孔。");
      }}>{d.head.versionId} · {d.text||"无文字草稿"}</button></div>
        <Button data-ai-legacy-remove size="sm" variant="outline" onClick={()=>removeDraft(d.id)}>移除</Button>
      </div>)}</section>}
      {catalogue&&!pair&&!busy&&!resumeKey&&<HistoryPanel catalogue={catalogue} archives={board?.archives} book={notes.book}
        locked={notesBlocked||local.pending} run={run} reuse={reuse}/>}
      </>}
    </main>
    <footer>本机隔离重建 · 仅修改独立副本</footer>
  </aside>
}
