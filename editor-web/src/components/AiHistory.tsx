import {useState} from "react";
import {Button} from "@/components/ui/button";
import {delta,operationName} from "@/lib/ai-change";
import {matchesHistory,parameterDiff,type Archive,type Catalogue,type Notebook,type Notes,type Version} from "@/lib/ai-history";
import {SourceDetails} from "./AiChange";
import type {useVersionNotes} from "./useVersionNotes";

type Props={
  catalogue:Catalogue;
  archives?:Archive[];
  book?:Notebook;
  locked:boolean;
  run:(versionId:string,action?:"undo"|"redo"|"restore")=>void;
  reuse:(text:string,origin:string)=>void;
};

function Snapshot({version:n,notes,archive,reuse}:{version:Version;notes?:Notes;archive?:Archive;reuse?:Props["reuse"]}) {
  const source=n.metadata.sourceInfo;
  const values=Object.entries(n.metadata.parameters??{});
  return <div className="ai-snapshot">
    <p>{n.parentVersionId?"父版本 "+n.parentVersionId:"初始版本"}
      {n.restoredFrom&&" · 恢复自 "+n.restoredFrom}
      {n.createdMs&&<><br/>{new Date(n.createdMs).toLocaleString("zh-CN",{hour12:false})}</>}</p>
    {source&&<SourceDetails info={source}/>}
    {values.length>0&&<dl className="ai-metrics" data-ai-params={n.versionId}>
      {values.map(([key,value])=><div key={key}><dt>{key}</dt><dd>{String(value)} mm</dd></div>)}
    </dl>}
    {archive&&<p>已验收 {archive.items.length} 项。完整对话与前后目标可在“已归档”中按版本查找。</p>}
    <p>普通批注 · {notes?.annotations.length??0} 条</p>
    {notes?.annotations.map(note=><div className="ai-task" key={note.id}>
      <p>{note.text}</p>
      {reuse&&<Button variant="outline" size="sm" disabled={note.text.length>300} data-ai-note-draft={note.id}
        onClick={()=>reuse(note.text,n.versionId+" 普通批注 "+note.id)}>转为修改草稿</Button>}
      {reuse&&note.text.length>300&&<p>超过 300 字，请另行简述要求。</p>}
    </div>)}
  </div>;
}

export function HistoryComparison({catalogue,version,book}:{catalogue:Catalogue;version:string;book?:Notebook}){
  const current=catalogue.versions.find(v=>v.versionId===catalogue.head.versionId);
  const requested=catalogue.versions.find(v=>v.versionId===version);
  if(!current||!requested)return <p role="alert">版本已变化，请重新核对。</p>;
  const changes=parameterDiff(current.metadata.parameters,requested.metadata.parameters);
  return <div data-ai-comparison>
    <p>当前 A · {current.versionId}　历史 B · {requested.versionId}</p>
    {changes.map(({key,from,to})=><p key={key}>{key}　{from??"未记录"} → {to??"未记录"} mm</p>)}
    <details><summary>查看历史版本的参数与普通批注</summary>
      <Snapshot version={requested} notes={book?.versions[version]}/>
    </details>
    <p>请切换前后模型并复核尺寸。确认后保留所有历史版本。</p>
  </div>;
}

export function HistoryPanel({catalogue,archives,book,locked,run,reuse}:Props) {
  const [query,setQuery]=useState("");
  const {head,versions,undoTarget,redoTarget}=catalogue;
  const byVersion=new Map(archives?.map(row=>[row.versionId,row]));
  const filtered=versions.filter(v=>matchesHistory(v,query,book?.versions[v.versionId],byVersion.get(v.versionId)));
  return <section className="ai-history" data-ai-history>
    <h3>版本历史 · {head.versionId}</h3>
    {(undoTarget||redoTarget)&&<div className="ai-actions">
      {undoTarget&&<Button size="sm" variant="outline" data-ai-undo disabled={locked}
        onClick={()=>run(undoTarget,"undo")}>预览撤销至 {undoTarget}</Button>}
      {redoTarget&&<Button size="sm" variant="outline" data-ai-redo disabled={locked}
        onClick={()=>run(redoTarget,"redo")}>预览重做至 {redoTarget}</Button>}
    </div>}
    {catalogue.priorTasks?.map(t=><p key={t.taskId} className="ai-note">
      上一会话任务 {t.taskId.slice(0,8)} · {t.status==="applied"?"已登记 "+t.versionId:
        t.status==="interrupted"?"中断，预览已作废。":"状态待核查，请核对版本记录。"} 未自动重试。
    </p>)}
    {versions.length>1&&<>
      <p>选定任一版本查看详情。恢复会新建版本，原记录仍然保留。</p>
      <input type="search" data-ai-history-filter className="ai-search" aria-label="筛选版本"
        value={query} onChange={e=>setQuery(e.target.value)} placeholder="版本、参数、批注或要求"/>
    </>}
    {filtered.length===0&&<p>没有符合条件的历史版本。</p>}
    {filtered.slice().reverse().map(v=>{
      const source=v.metadata.sourceInfo;
      const id=v.versionId,current=head.versionId===id;
      return <article key={id} data-ai-version={id} aria-current={current?"step":undefined}>
        <div className="ai-version"><b>{id}{current&&" · 当前"}</b>
          {!current&&<Button size="sm" variant="outline" data-ai-restore={id} disabled={locked}
            onClick={()=>run(id)}>预览恢复</Button>}
        </div>
        <details>
          <summary>{v.restoredFrom?"恢复自 "+v.restoredFrom:source?
            operationName(source.operation)+" "+delta(source):v.metadata.request??"初始样件"} · 详情</summary>
          <Snapshot version={v} notes={book?.versions[id]} archive={byVersion.get(id)} reuse={!locked?reuse:undefined}/>
        </details>
      </article>;
    })}
  </section>;
}

export function VersionNotesPanel({notes,version}:{notes:ReturnType<typeof useVersionNotes>;version:string}){
  if(!notes.enabled||(!notes.dirty&&!notes.current&&!notes.error&&!notes.typing))return null;
  return <section data-ai-notes>
    <h3>{version} 的普通批注</h3>
    {notes.typing?<p>请先完成或取消正在编辑的批注。</p>:notes.dirty?
      <p className="ai-note">批注有更改，请先保存至当前版本，再预览几何修改。批注内容不会作为指令执行。</p>:
      <p role="status">{notes.notice||"已记录 "+(notes.current?.annotations.length??0)+" 条批注。"}</p>}
    {notes.error&&<p role="alert">{notes.error}</p>}
    <div className="ai-actions">
      {notes.dirty&&<Button data-ai-save-notes size="sm" disabled={notes.locked||!notes.book} onClick={notes.save}>
        {notes.pending?"保存中…":"保存本版批注"}</Button>}
      {notes.error&&<Button variant="outline" size="sm" data-ai-reload-notes disabled={notes.locked}
        onClick={notes.refresh}>重新读取</Button>}
      {notes.current&&!notes.dirty&&notes.error&&<Button size="sm" variant="outline" disabled={notes.locked}
        onClick={notes.restore}>重新核对位置</Button>}
    </div>
  </section>;
}
