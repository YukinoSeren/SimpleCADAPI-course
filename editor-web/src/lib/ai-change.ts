import type { Hole } from "./ai-board";

type Rib={centerMm:number[];lengthMm:number;widthMm:number;heightMm:number;baseZMm:number};
type Slot={centerMm:number[];lengthMm:number;widthMm:number;through:boolean;depthMm:number};
export type SourceInfo = {
  fillet?:{corner:number[];radiusMm:number};
  plateThicknessMm?:number;
  newBore?:{offsetMm:number[];diameterMm:number;depthMm:number};
  slotBefore?:Slot;
  slotAfter?:Slot;
  ribBefore?:Rib;
  ribAfter?:Rib;
  operation:string;
  axis?:"X"|"Y";
  parameter:string;
  unit:string;
  originalMm:number;
  valueMm:number;
  parameterOriginalMm?:number;
  parameterValueMm?:number;
  defaultMm?:number|null;
  savedMm?:number|null;
  argumentMm?:number|null;
  impact:string[];
  preserve:string[];
  shared:boolean;
};

export type ChangeEvidence = {
  sourceInfo?:SourceInfo;
  materialChange?:"added"|"removed"|"both";
  materialDirection?:"added"|"removed"|"both";
  measured:number;
  addedVolumeMm3?:number;
  volume:number;
  target:Hole;
  after?:Hole;
  path:string;
  patch:string;
  level:string;
};

const names:Record<string,string> = {
  setDiameter:"孔径", setDepth:"孔深", setThickness:"板厚",
  moveBore:"孔位", setPosition:"孔位", setSlotWidth:"槽宽", setSlotLength:"槽长",
  addCornerFillet:"竖边圆角",setRibWidth:"筋厚", addBlindBore:"新增盲孔", setRibThickness:"筋厚", addHole:"新孔", setFillet:"圆角半径",
};
export const operationName = (key:string) => Object.hasOwn(names,key) ? names[key] : "尺寸";
export function delta(info:SourceInfo) {
  if(info.operation==="addCornerFillet"&&info.fillet){
    const [x,y]=info.fillet.corner;
    return "局部 X"+(x>0?"正":"负")+" Y"+(y>0?"正":"负")+"角 · R"+info.fillet.radiusMm+" mm";
  }
  if(info.operation==="addBlindBore"&&info.newBore)return "Ø"+info.newBore.diameterMm+" mm · 深 "+info.newBore.depthMm+" mm";
  const mark=info.operation==="setDiameter"?"Ø":info.operation==="moveBore"?"局部 "+info.axis+" ":"";
  return mark+info.originalMm+" → "+mark+info.valueMm+" mm";
}

const same=(a:number,b:number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b)<=0.01;
const nonempty=(v:unknown) => typeof v==="string" && v.trim().length>0;
const list=(v:unknown) => Array.isArray(v) && v.length>0 && v.every(nonempty);

// This is a presentation guard. It cannot authorize an operation or replace native acceptance.
export function incompleteChange(e:ChangeEvidence) {
  const s=e.sourceInfo;
  if(!s || !nonempty(s.parameter) || s.unit!=="mm" || !nonempty(s.operation)
    || !Number.isFinite(s.originalMm) || !Number.isFinite(s.valueMm)
    || s.originalMm===s.valueMm || typeof s.shared!=="boolean"
    || !list(s.impact) || !list(s.preserve)
    || !nonempty(e.level) || !nonempty(e.path) || !nonempty(e.patch)
    || !["setDiameter","setDepth","setThickness","moveBore","addBlindBore","setSlotWidth","setRibWidth","addCornerFillet"].includes(s.operation)
    || !Number.isFinite(e.measured) || !Number.isFinite(e.volume)
    || e.measured<=0 || e.volume<=0 || Math.abs(e.measured-e.volume)>1e-6) {
    return "来源、影响范围或实测结果不完整，不能确认。";
  }
  if(s.operation==="addBlindBore"){
    const a=e.target,b=e.after,newBore=s.newBore;
    if(e.level!=="L3" || (e.materialChange??e.materialDirection)!=="removed"
      || !a || !b || a.entryMm?.length!==3 || b.entryMm?.length!==3
      || !newBore || newBore.offsetMm?.length!==2 || !newBore.offsetMm.every(Number.isFinite)
      || !(Math.hypot(...newBore.offsetMm)>0) || !(newBore.diameterMm>0 && newBore.depthMm>0)
      || !same(newBore.diameterMm,s.valueMm) || !same(b.diameterMm,newBore.diameterMm) || !same(b.depthMm,newBore.depthMm)
      || !same(b.entryMm[0]-a.entryMm[0],newBore.offsetMm[0])
      || !same(b.entryMm[1]-a.entryMm[1],newBore.offsetMm[1]) || !same(a.entryMm[2],b.entryMm[2])
      || Math.abs(e.volume-Math.PI*newBore.diameterMm**2*newBore.depthMm/4)>1e-6){
      return "新孔的基准、偏移、尺寸或减材量不符，不能确认。";
    }
  }
  if(s.operation==="addCornerFillet"){
    const a=e.target,b=e.after,f=s.fillet,height=s.plateThicknessMm;
    if(e.level!=="L3" || (e.materialChange??e.materialDirection)!=="removed"
      || !a || !b || a.entryMm?.length!==3 || b.entryMm?.length!==3
      || a.entryMm.some((n,i)=>!same(n,b.entryMm[i])) || !same(a.depthMm,b.depthMm) || !same(a.diameterMm,b.diameterMm)
      || !f || !Array.isArray(f.corner) || f.corner.length!==2 || !f.corner.every(n=>n===1||n===-1)
      || s.originalMm!==0 || !(s.valueMm>0) || !same(f.radiusMm,s.valueMm)
      || typeof height!=="number" || !Number.isFinite(height) || !(height>0)
      || Math.abs(e.volume-height*f.radiusMm**2*(1-Math.PI/4))>1e-6){
      return "圆角方位、半径、板厚、定位孔或减材量不符，不能确认。";
    }
  }
  if(s.operation==="setRibWidth"){
    const a=e.target,b=e.after,u=s.ribBefore,v=s.ribAfter;
    if(!a || !b || a.entryMm?.length!==3 || b.entryMm?.length!==3
      || a.entryMm.some((n,i)=>!same(n,b.entryMm[i])) || !same(a.depthMm,b.depthMm) || !same(a.diameterMm,b.diameterMm)
      || !u || !v || u.centerMm?.length!==2 || v.centerMm?.length!==2
      || u.centerMm.some((n,i)=>!same(n,v.centerMm[i]))
      || !same(u.baseZMm,v.baseZMm) || !same(u.lengthMm,v.lengthMm) || !same(u.heightMm,v.heightMm)
      || !same(u.widthMm,s.originalMm) || !same(v.widthMm,s.valueMm)
      || (e.materialChange??e.materialDirection)!==(s.originalMm<s.valueMm?"added":"removed")
      || Math.abs(e.volume-u.lengthMm*u.heightMm*Math.abs(s.valueMm-s.originalMm))>1e-6){
      return "筋厚、筋中心、高度、长度或材料差无法核实，不能确认。";
    }
  }
  if(s.operation==="setSlotWidth"){
    const a=e.target,b=e.after,u=s.slotBefore,v=s.slotAfter;
    if(!a || !b || a.entryMm?.length!==3 || b.entryMm?.length!==3
      || a.entryMm.some((n,i)=>!same(n,b.entryMm[i])) || !same(a.depthMm,b.depthMm) || !same(a.diameterMm,b.diameterMm)
      || !u || !v || u.centerMm?.length!==2 || v.centerMm?.length!==2
      || u.centerMm.some((n,i)=>!same(n,v.centerMm[i]))
      || u.through!==true || v.through!==true || !same(u.lengthMm,v.lengthMm) || !same(u.depthMm,v.depthMm)
      || !same(u.widthMm,s.originalMm) || !same(v.widthMm,s.valueMm)
      || (e.materialChange??e.materialDirection)!==(s.originalMm<s.valueMm?"removed":"added")
      || Math.abs(e.volume-u.lengthMm*u.depthMm*Math.abs(s.valueMm-s.originalMm))>1e-6){
      return "通槽宽度、中心、长度、贯通或材料差无法核实，不能确认。";
    }
  }
  if(s.operation==="moveBore"){
    const a=e.target,b=e.after,axis=s.axis==="X"?0:1,other=axis===0?1:0;
    if((s.axis!=="X"&&s.axis!=="Y") || (e.materialChange??e.materialDirection)!=="both"
      || !a || !b || a.entryMm?.length!==3 || b.entryMm?.length!==3
      || !same(a.diameterMm,b.diameterMm) || !same(a.depthMm,b.depthMm)
      || !same(a.entryMm[axis],s.originalMm) || !same(b.entryMm[axis],s.valueMm)
      || !same(a.entryMm[other],b.entryMm[other]) || !same(a.entryMm[2],b.entryMm[2])
      || (typeof e.addedVolumeMm3!=="number" || !Number.isFinite(e.addedVolumeMm3) || Math.abs(e.addedVolumeMm3-e.measured)>1e-6)) {
      return "孔位平移的方向、前后尺寸或材料差与方案不符，不能确认。";
    }
  }
  if(s.operation==="setThickness") {
    const a=e.target,b=e.after;
    if(!a || !b || !same(a.diameterMm,b.diameterMm) || !same(a.depthMm,b.depthMm)
      || a.entryMm?.length!==3 || b.entryMm?.length!==3
      || !same(a.entryMm[0],b.entryMm[0]) || !same(a.entryMm[1],b.entryMm[1])
      || !same(b.entryMm[2]-a.entryMm[2],s.valueMm-s.originalMm)) {
      return "基准面、板厚或定位孔的前后实测不一致，不能确认。";
    }
  }
  if(s.operation==="setDiameter" || s.operation==="setDepth") {
    const a=e.target,b=e.after;
    const key=s.operation==="setDiameter"?"diameterMm":"depthMm";
    const keep=key==="diameterMm"?"depthMm":"diameterMm";
    if(!a || !b || !same(a[key],s.originalMm) || !same(b[key],s.valueMm)
      || !same(a[keep],b[keep]) || a.entryMm?.length!==3 || b.entryMm?.length!==3
      || a.entryMm.some((v,i)=>!same(v,b.entryMm[i]))) {
      return "所选孔的前后实测与参数方案不一致，不能确认。";
    }
  }
  return "";
}
