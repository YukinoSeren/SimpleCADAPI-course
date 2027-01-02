import {useEffect,useRef,useState} from "react";
import {call, type Controls} from "@/lib/ai-preview";
import type {useAnnotations} from "@/lib/useAnnotations";
import {sameHead,type Head,type Notebook, type Notes} from "@/lib/ai-history";
import {checkRecordRevision, INSPECTION_RECORD_SCHEMA, parseInspectionRecord} from "@/lib/inspection-record";
import {annotationMappingProblems, annotationRecordOf, cameraRecordOf,
  incompleteInstanceMappings, resolveAnnotationRecords, type AnchorSource} from "@/lib/inspection-session";
import {localCadPointToWorld} from "@/scene/explode-pose";

export type NotesContext={
  annotation?:ReturnType<typeof useAnnotations>;
  notebook?:string;
  recordBusy?:boolean;
};
type Config={modelRevision?:string;bindingId?:string};
type Context=Controls & NotesContext;

function live(c:Context,config:Config){
  const view=c.viewRef.current;
  const gate=c.store.gate();
  if(!view||!gate.allowed||c.store.reviewing||c.blocked||c.recordBusy||!c.notebook||!c.annotation
    ||!config.modelRevision||!config.bindingId||gate.state.bindingId!==config.bindingId
    ||view.engine.currentBindingId!==config.bindingId)return;
  const source:AnchorSource={
    nodeIdForOccurrence:key=>view.nodeIdForOccurrence(key),
    nodeOccurrence:id=>view.engine.nodeOccurrence(id),
  };
  if(incompleteInstanceMappings(view.engine.nodes,source).length)return;
  return {view,source,annotation:c.annotation,modelRevision:config.modelRevision,bindingId:config.bindingId,notebook:c.notebook};
}

function verified(l:NonNullable<ReturnType<typeof live>>, snapshot:Notes) {
  const parsed=parseInspectionRecord({
    schema:INSPECTION_RECORD_SCHEMA,
    model:{notebook:l.notebook,modelRevision:snapshot.modelRevision},
    camera:cameraRecordOf(l.view.getCameraState()),
    annotations:snapshot.annotations,
  });
  if(!parsed.ok||!checkRecordRevision(parsed.value,{status:"verified",model_revision:l.modelRevision}).accepted){
    throw new Error("批注格式或模型版本不符，保留记录，未自动重绑。");
  }
  const mapped=resolveAnnotationRecords(parsed.value.annotations,l.source,
    {bindingId:l.bindingId,modelRevision:l.modelRevision});
  if(!mapped.ok)throw new Error("批注所在实例已变化，未在相似实体上重显。");
  return mapped.items;
}

export function useVersionNotes(c:Context,head:Head|undefined,config:Config,frozen:boolean){
  const [book,setBook]=useState<Notebook>();
  const [error,setError]=useState("");
  const [notice,setNotice]=useState("");
  const [pending,setPending]=useState(false);
  const [retry,setRetry]=useState(0);
  const [saved,setSaved]=useState("[]");
  const [applied,setApplied]=useState<string>();
  const operation=useRef(0);
  const current=head&&book&&sameHead(head,book.head)?book.versions[head.versionId]:undefined;
  const key=head ? head.versionId+"/"+head.headGeneration+"/"+head.manifestDigest : "";
  const fingerprint=()=>JSON.stringify(c.annotation?.snapshot().map(annotationRecordOf)??[]);
  const dirty=JSON.stringify(c.annotation?.annotations.map(annotationRecordOf)??[])!==saved;
  const typing=!!(c.annotation?.draft||c.annotation?.editing);
  const enabled=!!c.annotation&&!!config.modelRevision&&!!head;
  const locked=frozen||pending||typing||c.blocked||!!c.recordBusy;
  const active=useRef({c,head,config});
  active.current={c,head,config};

  useEffect(()=>{
    if(!enabled)return;
    const seq=++operation.current;
    setPending(true);setNotice("");setError("");setBook(undefined);
    void call("notes").then((data:Notebook)=>{
      if(seq!==operation.current)return;
      if(!sameHead(data.head,head)||!Number.isSafeInteger(data.revision)||!data.versions)
        throw new Error("批注与当前版本不一致，请重新打开编辑器。");
      setBook(data);
    }).catch(e=>{if(seq===operation.current)setError(e.message||"无法读取本机批注。")})
      .finally(()=>{if(seq===operation.current)setPending(false)});
    return ()=>{operation.current++};
  },[key,enabled,retry]);

  function restore(automatic=false){
    if(!current||locked)return;
    if(automatic && (dirty || c.annotation?.snapshot().length || applied===key))return;
    const l=live(c,config);
    if(!l)return;
    setApplied(key);
    try{
      const items=verified(l,current);
      l.annotation.replaceAll(items);
      setSaved(JSON.stringify(items.map(annotationRecordOf)));
      setNotice("已恢复 "+items.length+" 条普通批注。");setError("");
    }catch(e){setError((e as Error).message)}
  }
  useEffect(()=>{
    if(!current||locked||applied===key||dirty)return;
    const attempt=()=>restore(true);
    attempt();
    return c.store.subscribe(attempt);
  },[book,key,locked,applied,dirty,c.notebook,c.annotation?.annotations,config.bindingId]);

  async function save(){
    if(!book||!head||locked||!sameHead(book.head,head))return;
    const seq=++operation.current;
    setPending(true);setError("");setNotice("");
    try{
      const l=live(c,config);
      if(!l)throw new Error("当前画面或实例绑定尚未就绪，请稍后保存。");
      const items=l.annotation.snapshot();
      const problems=annotationMappingProblems(items,l.source,{
        bindingId:l.bindingId,gateAllowed:true,revision:{status:"verified",modelRevision:l.modelRevision}
      });
      if(problems.length)throw new Error("批注对应的实例已失效。请先核对或重新标注。");
      const before=fingerprint();
      if(before!==JSON.stringify(l.annotation.annotations.map(annotationRecordOf)))throw new Error("批注刚发生变化，请再次保存。");
      const annotations=items.map(item=>{
        const posed=l.view.inspectionPose(item.nodeId);
        if(!posed)throw new Error("批注位置不确定，已停止保存。");
        const world=localCadPointToWorld(posed.pose,item.localCadPointMm);
        return annotationRecordOf({...item,anchor_world_mm_at_save:[world.x*1000,world.y*1000,world.z*1000]});
      });
      verified(l,{modelRevision:l.modelRevision,annotations});
      const data:Notebook=await call("notes/save",{head,revision:book.revision,annotations});
      if(seq!==operation.current)return;
      if(!sameHead(data.head,active.current.head)||data.revision<=book.revision
         ||data.versions[head.versionId]?.modelRevision!==l.modelRevision)
        throw new Error("批注保存结果尚未核实，请重新读取。");
      setBook(data);setApplied(key);setSaved(before);
      setNotice("已保存 "+annotations.length+" 条普通批注至 "+head.versionId+"。");
    }catch(e){if(seq===operation.current)setError((e as Error).message)}
    finally{if(seq===operation.current)setPending(false)}
  }
  return {book,current,dirty,typing,enabled,pending,locked,error,notice,
    refresh:()=>setRetry(n=>n+1),save,restore:()=>restore(false)};
}
