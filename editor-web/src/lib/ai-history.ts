import type { SourceInfo } from "./ai-change";
import type { AnnotationRecord } from "./inspection-record";
import type { Board } from "./ai-board";

export type Head={versionId:string;headGeneration:number;manifestDigest:string};
export type Version={
  versionId:string;
  parentVersionId?:string|null;
  restoredFrom:string|null;
  createdMs?:number;
  metadata:{request?:string;parameters?:Record<string,number>;sourceInfo?:SourceInfo;revision?:string};
};
export type Catalogue={
  head:Head;undoTarget?:string|null;redoTarget?:string|null;
  priorTasks?:{taskId:string;status:string;versionId?:string}[];
  versions:Version[];
};
export type Notes={modelRevision:string;annotations:readonly AnnotationRecord[]};
export type Notebook={head:Head;revision:number;versions:Record<string,Notes>};
export type Archive=Board["archives"][number];

export function sameHead(a?:Head,b?:Head) {
  return !!a && !!b && a.versionId===b.versionId && a.headGeneration===b.headGeneration && a.manifestDigest===b.manifestDigest;
}
export function parameterDiff(before?:Record<string,number>, after?:Record<string,number>) {
  if(!before || !after)return [];
  return [...new Set([...Object.keys(before),...Object.keys(after)])]
    .filter(key=>before[key]!==after[key])
    .map(key=>({key,from:before[key],to:after[key]}));
}

export function matchesArchive(row:Archive,query:string) {
  const needle=query.trim().toLocaleLowerCase();
  if(!needle) return true;
  return [row.versionId,...row.items.flatMap(t=>[
    t.original,t.intent?.requestText,row.results?.[t.id]?.memberKey,
    ...t.messages.map(m=>m.text)
  ])].some(text=>text?.toLocaleLowerCase().includes(needle));
}

export function matchesHistory(v:Version, query:string, notes?:Notes, archive?:Archive) {
  const needle=query.trim().toLocaleLowerCase();
  if(!needle) return true;
  return [v.versionId,v.metadata.request,v.metadata.sourceInfo?.parameter,
    ...Object.keys(v.metadata.parameters??{}),...(notes?.annotations??[]).map(n=>n.text),
  ].some(text=>text?.toLocaleLowerCase().includes(needle)) || (!!archive && matchesArchive(archive,needle));
}
