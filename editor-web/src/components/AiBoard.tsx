import { useEffect, useRef, useState } from "react";
import { delta,operationName } from "@/lib/ai-change";
import { matchesArchive,type Version } from "@/lib/ai-history";
import { Button } from "@/components/ui/button";
import { taskNumber, type Board, type Edit, type Task, type Target } from "@/lib/ai-board";
import type { AiPick } from "@/lib/ai-contract";

type Props = {
  versions?:Version[];
  board: Board;
  active: string | null;
  current?: {pick:AiPick; target:Target};
  onArchive?: () => void;
  reuse?: (text:string,label:string)=>void;
  locked: boolean;
  select: (id:string|null) => void;
  drafts: Record<string,string>;
  draft: (id:string, text:string) => void;
  edit: (action:Edit) => Promise<boolean>;
  submit: () => void;
};

function Dialogue({task}: {task:Task}) {
  const view = useRef<HTMLDivElement>(null);
  const messages = task.messages ?? [];
  useEffect(() => {
    if(view.current) view.current.scrollTop = view.current.scrollHeight;
  }, [task.id, task.revision]);
  return <div ref={view} className="ai-dialogue" data-ai-messages={task.id}>
    {messages[0]?.text !== task.original && <p>首次要求 · {task.original || "待填写"}</p>}
    {messages.map((m, i) =>
      <div key={i} className={m.role === "user" ? "ai-said" : "ai-advice"}>
        <b>{m.origin==="proposal" ? "建议内容" : m.role === "user" ? "我" : "清单校验"}</b>
        <div>{m.text}</div>
      </div>)}
  </div>;
}

function Archives({archives, onArchive,reuse,versions}:Pick<Board,"archives"> & Pick<Props,"onArchive"|"reuse"|"versions">) {
  const [filter,setFilter]=useState("");
  const records=archives.filter(row=>matchesArchive(row,filter));
  if (!archives.length) return null;
  return <details className="ai-archives" data-ai-archive
    onToggle={event => {if(event.currentTarget.open)onArchive?.()}}>
    <summary>已归档 · {archives.length} 个版本</summary>
    <p>历史尺寸按当时的模型显示，未在当前视图重新定位。</p>
    <input className="ai-search" type="search" value={filter} data-ai-archive-filter
      onChange={e=>setFilter(e.target.value)} aria-label="筛选归档" placeholder="版本、成员或对话"/>
    {!records.length&&<p>没有符合条件的任务。</p>}
    {records.map(record => <details key={record.versionId}>
      <summary>{record.versionId} · {record.items.length} 项</summary>
      {record.items.map(t => {
        const source=record.items.length===1?versions?.find(v=>v.versionId===record.versionId)?.metadata.sourceInfo:undefined;
        const result = record.results?.[t.id];
        const after = result?.after;
        return <div className="ai-task" key={t.id}>
          {after && result.memberKey && Array.isArray(after.entryMm)
            && Number.isFinite(after.diameterMm) && Number.isFinite(after.depthMm) ? <>
            <b>成员 {result.memberKey} · ({after.entryMm.join(", ")}) mm</b>
            {source&&source.operation!=="setDiameter"&&source.operation!=="setDepth"?
              <p data-ai-archived-delta={t.id}>{operationName(source.operation)}　{delta(source)}。
                {source.operation==="addBlindBore"?"保留原孔。":source.operation==="moveBore"?"保留原孔径与孔深。":"上方坐标为定位孔孔心。"}</p>:
            t.intent?.operation==="addBlindBore"?
              <p data-ai-archived-delta={t.id}>新增 Ø{after.diameterMm} mm · 深 {after.depthMm} mm。保留原孔。</p>:
              <p data-ai-archived-delta={t.id}>实测 {Number.isFinite(result.before?.diameterMm)
              ? "Ø" + result.before.diameterMm + " → " : ""}Ø{after.diameterMm} mm · 深 {result.before?.depthMm} → {after.depthMm} mm</p>}
            <p>原孔心 ({result.before?.entryMm?.join(", ")}) mm。验收结果已登记至 {record.versionId}。</p>
          </> : <p className="ai-note">归档结果未核实，无法在当前模型重新定位。</p>}
          <Dialogue task={t}/>
          <p className="ai-note">归档属于历史版本，不能凭旧编号指向当前模型。</p>
          {reuse&&(t.intent?.requestText||t.original)&&<Button size="sm" variant="outline" data-ai-archive-reuse={t.id}
            onClick={()=>reuse(t.single?.requestText||t.intent?.requestText||t.original,record.versionId+" 已归档任务")}>取回要求并重新点选</Button>}
        </div>;
      })}
    </details>)}
  </details>;
}

export function Dependencies({board}:Pick<Props,"board">) {
  const {graph:g, items} = board;
  const number = (id:string) => taskNumber(items, id);
  return <div data-ai-edges>
    {g.cycles.map((cycle,i) =>
      <p key={i} className="ai-note">循环依赖 · {cycle.map(number).join(" → ")}。请取消一项前置关系。</p>)}
    {g.edges.map((edge,i) => <p key={i} className="ai-note">
      <b>{number(edge.from)} → {number(edge.to)}</b>　{edge.reason}
    </p>)}
    {g.excluded.length > 0 && <p data-ai-blocked>
      待处理 {g.excluded.map(number).join("、")}。请在各项对话中澄清、修改或移除要求。
    </p>}
    {g.included.length > 0 && <p>
      本次包含 {g.included.map(number).join("、")}。计划顺序 {g.operations.map(op => op.ids.map(number).join(" + ")).join(" → ")}。{g.partial
        ? "先查看独立项，待全部解决后再重建。" : "组合重建后仍需审阅和确认。"}
    </p>}
  </div>;
}

export function AiBoard({versions,board, active, select, locked, current, edit, submit, drafts, draft, onArchive, reuse}:Props) {
  const {items, graph} = board;
  const individual = items.length===1 && items[0].single;
  const number = (id:string) => taskNumber(items, id);
  async function send(id:string) {
    const text = drafts[id];
    if (text?.trim() && await edit({op:"message", id, text})) draft(id, "");
  }

  if (!items.length && !board.archives.length) return null;
  return <section data-ai-board={board.revision}>
    {items.length > 0 && <>
      <h3>修改清单 · {items.length} 项</h3>
      <p>第 {board.revision} 次修订 · 仅本机保存。各项对话和目标独立，提交前可调整顺序。</p>
      {items.map((t,i) => {
        const {id, target} = t;
        const open = active === id;
        const waiting = graph.excluded.includes(id);
        const impact = graph.impacts?.[id];
        const latest = t.messages.slice().reverse().find(m => m.role === "user")?.text;
        return <article key={id} data-ai-row={id} className="ai-task">
          <button type="button" data-ai-thread={id} aria-expanded={open}
            className="ai-row-title" onClick={() => select(open ? null : id)}>
            <span><b>{number(id)}</b>　Ø{target.diameterMm}{t.intent && " → Ø"+t.intent.diameterMm} mm</span>
            <span>{open ? "收起" : "对话"} {open ? "−" : "+"}</span>
          </button>
          <p>{target.definitionId} · ({target.entryMm.join(", ")}) mm</p>
          <p className={waiting || t.stale ? "ai-note" : ""} data-ai-task-status>
            {t.stale ? "基线已变化，请重新拾取" : t.single ? "待单项预览" : !t.intent ? "待澄清" :
              waiting ? "等待解决" : "待验收"} · {t.single?.requestText || t.intent?.requestText || latest || "未填写"}
          </p>
          <div className="ai-actions">
            <Button variant="outline" size="sm" data-ai-up={id} disabled={locked || i === 0}
              onClick={() => edit({op:"move", id, index:i-1})}>上移</Button>
            <Button variant="outline" size="sm" data-ai-down={id} disabled={locked || i+1 === items.length}
              onClick={() => edit({op:"move", id, index:i+1})}>下移</Button>
            <Button variant="ghost" size="sm" data-ai-remove={id} disabled={locked}
              onClick={() => edit({op:"remove", id})}>移除</Button>
          </div>
          {open && <div className="ai-thread">
            <Dialogue task={t}/>
            {!individual && impact && <details>
              <summary>初筛依据 · 修订 {t.revision}</summary>
              <p>读取 {impact.readSet.length} 项，写入 {impact.writeSet.length} 项。涉及 {impact.affectedOccurrences.length} 个实例。</p>
              {impact.regions.allowedRemove.map((range,i) => <p key={i}>
                允许减材半径 {range.innerMm} 至 {range.outerMm} mm，深 {target.depthMm} mm。保持孔心和轴线。
              </p>)}
              {t.intent?.keepOtherDiameterMm != null &&
                <p>其余孔最终均须保持 Ø{t.intent.keepOtherDiameterMm} mm。</p>}
              {impact.unknowns.map(reason => <p key={reason}>{reason}</p>)}
            </details>}
            {t.choices.map(choice => <Button key={choice.id} variant="outline" disabled={locked || t.stale}
              className="ai-choice" data-ai-choice={choice.id}
              onClick={() => edit({op:"choose", id, choice:choice.id})}>
              选择 · {choice.label}
            </Button>)}
            {t.choices.length > 0 && <p>选择只更新清单。需要另行预览，确认后才会应用。</p>}
            <label>补充或改写 {number(id)}
              <textarea data-ai-message maxLength={300} disabled={locked || t.stale}
                placeholder="直径改到 7 mm，孔深不变，只改这个孔。"
                value={drafts[id] ?? ""} onChange={e => draft(id,e.target.value)}/>
            </label>
            <div className="ai-actions">
              <Button size="sm" data-ai-send disabled={locked || t.stale || !drafts[id]?.trim()}
                onClick={() => send(id)}>发送</Button>
              <Button size="sm" variant="outline" disabled={locked || t.stale || !t.original}
                onClick={() => draft(id,t.original)}>取回原文</Button>
            </div>
            <details open={t.stale || undefined}>
              <summary>重新绑定目标</summary>
              <p>先拾取新孔，替换后请重新说明要求。原对话保留。</p>
              {current && <p>当前选孔 · ({current.target.entryMm.join(", ")}) mm</p>}
              <Button size="sm" data-ai-repick={id} variant="outline" disabled={locked || !current}
                onClick={() => current && edit({op:"repick", id, pick:current.pick})}>改用当前选孔</Button>
            </details>
            {items.length > 1 && <details>
              <summary>前置任务 · {t.after.length}</summary>
              {items.filter(p => p.id !== id).map(p =>
                <label className="ai-dep" key={p.id}>
                  <input type="checkbox" checked={t.after.includes(p.id)} disabled={locked}
                    data-ai-dependency={p.id}
                    onChange={e => edit({op:"depends", id, after: e.target.checked
                      ? [...t.after,p.id] : t.after.filter(key => key !== p.id)})}/>
                  {number(p.id)} · {p.intent?.requestText || p.original || "待填写"}
                </label>)}
            </details>}
          </div>}
        </article>;
      })}
      {!individual&&<><h3>冲突与依赖</h3><Dependencies board={board}/></>}
      <Button data-ai-batch onClick={submit} disabled={locked || (individual ? items[0].stale : !graph.included.length)}>
        {individual||items.length===1 ? "预览此项" : graph.partial ? "预览独立项" : "预览整个批次"}
      </Button>
    </>}
    <Archives versions={versions} archives={board.archives} onArchive={onArchive} reuse={reuse}/>
  </section>;
}
