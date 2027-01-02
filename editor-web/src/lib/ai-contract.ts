import type { InspectionHit } from './inspection-contracts';
export type AiPick = Pick<InspectionHit,'bindingId'|'occurrenceKey'|'definitionBindingKey'|'topologyToken'|'kind'|'sceneGeneration'|'poseRevision'> & {localPointMm:readonly number[]};
export function validPick(value:unknown):value is AiPick {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const p=value as Record<string,unknown>;
  return Object.keys(p).length===8 && ['bindingId','occurrenceKey','definitionBindingKey','topologyToken'].every(k=>
    typeof p[k]==='string' && p[k].length>0 && new TextEncoder().encode(p[k]).length<=512)
    && (p.kind==='edge'||p.kind==='face') && new RegExp('^'+p.kind+'_[0-9]+$').test(String(p.topologyToken))
    && [p.sceneGeneration,p.poseRevision].every(n=>Number.isSafeInteger(n)&&Number(n)>=0)
    && Array.isArray(p.localPointMm)&&p.localPointMm.length===3&&p.localPointMm.every(v=>typeof v==='number'&&Math.abs(v)<1e8);
}
export function toPick(hit:InspectionHit){
  const {bindingId,occurrenceKey,definitionBindingKey,kind,topologyToken,sceneGeneration,poseRevision,localCadPointMm}=hit;
  const pick={bindingId,occurrenceKey,definitionBindingKey,kind,topologyToken,sceneGeneration,poseRevision,localPointMm:[...localCadPointMm]};
  return validPick(pick)?pick:null;
}
