import type { AiPick } from "./ai-contract";
import type { SourceInfo } from "./ai-change";

export type Hole = {diameterMm:number; depthMm:number; entryMm:number[]};
export type Target = Hole & {definitionId:string; wallToken:string; sourceInfo?:SourceInfo; kind?:string; thicknessMm?:number};
export type Task = {
  id:string; revision:number; pick:AiPick; target:Target; original:string;
  single?:{operation:string;requestText:string};
  messages:{origin?:string;role:"user"|"assistant"; text:string}[];
  choices:{id:string; label:string}[];
  intent:null | {operation?:string;requestText:string; diameterMm:number; keepOtherDiameterMm?:number};
  after:string[]; stale:boolean;
};
type Impact = {
  readSet:string[]; writeSet:string[]; affectedOccurrences:string[];
  regions:{allowedRemove:{innerMm:number;outerMm:number}[]}; unknowns:string[];
};
type Graph = {
  impacts?:Record<string,Impact>;
  edges:{kind:string; from:string; to:string; reason:string}[];
  cycles:string[][]; included:string[]; excluded:string[]; partial:boolean;
  operations:{id:string; ids:string[]}[];
};
export type Board = {
  revision:number; items:Task[]; graph:Graph;
  archives:{versionId:string; items:Task[]; results:Record<string, {
    memberKey:string; before:Hole; after:Hole; operation:string;
  }>}[];
};
export type Edit =
  | {op:"add"; pick:AiPick; text:string; original?:string}
  | {op:"addMany"; picks:AiPick[]; text:string}
  | {op:"remove"; id:string}
  | {op:"message"; id:string; text:string}
  | {op:"repick"; id:string; pick:AiPick}
  | {op:"choose"; id:string; choice:string}
  | {op:"move"; id:string; index:number}
  | {op:"depends"; id:string; after:string[]};

export type Batch = {
  revision:number; partial:boolean; included:string[]; excluded:string[];
  items:{id:string; ids:string[]; before:Hole; after:Hole; memberKey:string}[];
};
export type BatchView = Batch & {tasks:Task[]};

export function taskNumber(tasks:Task[], id:string) {
  const index = tasks.findIndex(t => t.id === id);
  return index < 0 ? "已移除项" : "#" + String(index + 1).padStart(2, "0");
}

function sameMembers(a:string[], b:string[]) {
  return a.length === b.length && new Set(a).size === a.length && new Set(b).size === b.length
    && a.every(id => b.includes(id));
}

function matches(a:Hole, b:Hole) {
  return Math.abs(a.diameterMm - b.diameterMm) <= .01 && Math.abs(a.depthMm - b.depthMm) <= .01
    && a.entryMm.length === 3 && b.entryMm.length === 3
    && a.entryMm.every((v,i) => Math.abs(v - b.entryMm[i]) <= .01);
}

/** Before presenting any frame, bind a server review to the exact list the user submitted.
 * A merged operation must retain every source task; a partial result stays partial. */
export function bindReview(board:Board, batch:Batch): BatchView {
  const map = new Map(board.items.map(task => [task.id, task]));
  if (!batch || batch.revision !== board.revision || !batch.items.length
    || batch.partial !== (batch.excluded.length > 0)
    || !sameMembers(board.items.map(task => task.id), [...batch.included, ...batch.excluded])
    || board.graph.partial !== batch.partial
    || !sameMembers(board.graph.included, batch.included)
    || batch.items.length !== board.graph.operations.length
    || batch.items.some((op,i) => op.id !== board.graph.operations[i].id
      || !sameMembers(op.ids, board.graph.operations[i].ids))
    || !sameMembers(batch.items.flatMap(op => op.ids), batch.included)
    || batch.items.some(op => !op.ids.includes(op.id) || op.ids.some(id => {
      const task = map.get(id);
      return !task?.intent || task.stale || !matches(task.target, op.before)
        || !matches({...task.target, diameterMm:task.intent.diameterMm}, op.after);
    }))) {
    throw new Error("批次清单、目标或验收报告已变化，请重新核对。");
  }
  return {...batch, tasks:board.items};
}
