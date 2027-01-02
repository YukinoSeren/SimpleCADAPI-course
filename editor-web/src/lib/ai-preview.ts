import type { RefObject } from "react";
import { parsePreview, type PreviewData } from "./preview";
import { parsePreviewState, type PreviewState, type PreviewStateStore } from "./preview-state";
import type { InspectionSwitch } from "./inspection-switch";
import type { SceneView } from "@/scene/scene-view";
import type { UseSectionToolResult } from "@/components/SectionPanel";
import type { useExplodeSteps } from "./useExplodeSteps";

import { boardIdentity, pageId } from "./ai-session";
export { pageId } from "./ai-session";
export const pageHeaders={"X-Sca-Page":pageId};
export const api="/api/ai-edit/v1/";
export const queryUrl=(binding:string, op:string)=>{
  const id=/^ai-([a-f0-9]{32})-([AB])$/.exec(binding);
  return id ? api+"previews/"+id[1]+"/"+id[2]+"/"+op : "/api/"+op;
};
export type Controls={
  viewRef:RefObject<SceneView|null>; store:PreviewStateStore; tools:InspectionSwitch;
  section:UseSectionToolResult; explode:ReturnType<typeof useExplodeSteps>; refresh():void; blocked:boolean;
};
export type Side="A"|"B";
type Shot={model:PreviewData;state:PreviewState;digest:string;nonce:string};
export type Pair={A:Shot;B:Shot;id:string;base:string;challenge?:string};

export class ApiError extends Error {
  readonly status:number;
  readonly code:string;
  constructor(status:number,code:string,message:string){super(message);this.status=status;this.code=code}
  get unsupported(){return this.status===422&&this.code==="ValueError"&&this.message.startsWith("unsupported_feature:")}
}

/** Local, anonymous durations only. Measurements have no task, page, model or source identifiers. */
export function startTimer(label:string){
  const clock=globalThis.performance;
  const start=clock?.now?.();
  let done=false;
  return (ok=true)=>{
    if(done||start===undefined||!clock?.measure)return;
    done=true;
    try{clock.measure("simplecad.ai."+label,{start,end:clock.now(),detail:{ok}})}catch{/* optional */}
  };
}

async function send(path:string,options:RequestInit){
  try{return await fetch(path,{...options,redirect:"error"})}
  catch{throw new ApiError(0,"transport","无法连接本机编辑器，请核对服务和连接。")}
}

export async function call(path:string,body?:unknown,active?:()=>boolean){
  const headers = ["board", "board/edit", "batches/submit", "submit", "notes", "notes/save", "assist", "assist/cancel"].includes(path)
    ? {...pageHeaders, "X-Sca-Board":await boardIdentity()} : pageHeaders;
  // Retrieving a page identity may outlive the active selection or provider.
  if(active && !active())throw new ApiError(0,"stale","选择已变化，未发送建议请求。");
  const response=await send(api+path,body===undefined?{cache:"no-store",headers}:{
    method:"POST",headers:{...headers,"Content-Type":"application/json","X-Sca-Ai":"1"},body:JSON.stringify(body)
  });
  const value=await response.json().catch(()=>{
    throw new ApiError(0,"transport","服务应答中断，请核对原请求。");
  });
  if(!response.ok) throw new ApiError(response.status,value.code,value.error??"操作失败");
  return value;
}

async function load(id:string,side:Side):Promise<Shot>{
  const r=await send(api+"previews/"+id+"/"+side,{cache:"no-store",headers:pageHeaders});
  if(!r.ok) {
    const reason=await r.json().catch(()=>null);
    throw new ApiError(r.status,reason?.code??"preview",side+" 侧未载入（"+r.status+"）"+(reason?.error??""));
  }
  const state=parsePreviewState(JSON.parse(r.headers.get("X-Sca-Preview-State")??"null"));
  const data=await r.arrayBuffer().catch(()=>{
    throw new ApiError(0,"transport",side+" 侧传输中断，请重新核对原请求。");
  });
  const digest=[...new Uint8Array(await crypto.subtle.digest("SHA-256",data))].map(x=>x.toString(16).padStart(2,"0")).join("");
  if(digest!==r.headers.get("X-Scene-Digest")||!state.ok||state.value.bindingId!=="ai-"+id+"-"+side) throw new Error(side+" 侧预览身份不符");
  const model=parsePreview(data);
  if(!model.nodes.length||model.missing.length)throw new Error("预览缺少实体");
  return {model,state:state.value,digest,nonce:r.headers.get("X-Review-Nonce")??""};
}
export async function loadPair(id:string,store:PreviewStateStore):Promise<Pair>{
  const base=store.official?.bindingId;
  // Pin the official generation before either side is installed. Preserve the precise failing side.
  async function read(side:Side){
    const finish=startTimer("load-"+side);
    try{const shot=await load(id,side);finish();return shot}
    catch(e){finish(false);throw e}
  }
  const A=await read("A");
  if(!base||!store.gate().allowed||base!==store.official?.bindingId)throw new Error("原模型已更新");
  const B=await read("B");
  if(!base||!store.gate().allowed||base!==store.official?.bindingId)throw new Error("原模型已更新");
  return {A,B,id,base};
}

/** Install the mesh, identity and pose in the same event. Only a presented frame completes the change. */
export function present(c:Controls,pair:Pair,side:Side|null){
  const view=c.viewRef.current, {store,section,explode}=c;
  if(!view||!store.gate().allowed||store.official?.bindingId!==pair.base)throw new Error("需要重载当前模型");
  if(section.draggingPointerIdRef.current!==null)throw new Error("请先结束剖切拖动");
  const shot=pair[side??"A"];
  const step=view.engine.presentedFrame?.explode?.step??0;
  const expected=side?shot.state.bindingId:pair.base;
  const old=view.engine.presentedFrame;
  const camera=view.getCameraState();
  const clip=section.active&&section.targetNodeId?{target:section.targetNodeId,axis:section.axis,flipped:section.flipped,
    hidden:section.hideFrame,offset:section.getLiveOffsetMm()}:null;
  if(c.tools.active!=="measurement")c.tools.stop();
  view.loadPreview(shot.model);
  // The explode player keys its binding by scene generation, so load the new geometry first.
  store.showReview(side?shot.state:null);
  view.setCameraState(camera);
  explode.restoreInstant(step);
  if(clip){
    if(!view.getSectionClip())section.toggle();
    section.selectTarget(clip.target);
    if(clip.axis!=="z")section.selectAxis(clip.axis);
    if(clip.flipped)section.toggleFlip(false);
    section.commitOffset(clip.offset);
    section.setHideFrame(clip.hidden);
  }
  c.refresh();
  const engine=view.engine;
  return new Promise<NonNullable<typeof old>>((resolve,reject)=>{
    const stop=engine.onFramePresented(frame=>{
      if(frame.binding?.bindingId!==expected||frame.binding.bindingStatus!=="ready"||
        frame.frameId===old?.frameId||frame.explode?.settled===false)return;
      clearTimeout(timer);stop();resolve(frame);
    });
    const timer=window.setTimeout(()=>{stop();reject(new Error("未收到当前侧完整呈现帧"));},5000);
    engine.requestFrame();
  });
}

type Frame=Awaited<ReturnType<typeof present>>;

export function sameView(a:Frame|null|undefined,b:Frame|null|undefined){
  return !!a&&!!b&&a.binding?.bindingId===b.binding?.bindingId&&b.binding?.bindingStatus==="ready"&&
    a.sceneGeneration===b.sceneGeneration&&a.viewportGeneration===b.viewportGeneration&&
    a.poseRevision===b.poseRevision&&b.explode?.settled!==false;
}

export function counters(f:Frame){
  const {frameId,sceneGeneration,viewportGeneration,poseRevision}=f;
  return {bindingId:f.binding?.bindingId,frameId,sceneGeneration,viewportGeneration,poseRevision};
}

export async function acknowledge(pair:Pair,side:Side,f:Frame){
  if(!pair.challenge||f.binding?.bindingId!==pair[side].state.bindingId||!sameView(f,f))
    throw new Error("当前帧与模型不符，请重新查看");
  await call("previews/"+pair.id+"/presented",{
    ...counters(f),challenge:pair.challenge,sceneDigest:pair[side].digest
  });
}
