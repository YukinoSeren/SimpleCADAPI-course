import {createElement as h} from "react";
import {renderToStaticMarkup as render} from "react-dom/server";
import {describe,expect,it} from "vitest";
import {incompleteChange,type SourceInfo} from "@/lib/ai-change";
import {matchesHistory,parameterDiff,sameHead,type Catalogue,type Notebook} from "@/lib/ai-history";
import type {Pair,Controls} from "@/lib/ai-preview";
import {ReviewPanel,type Review} from "./AiReview";
import {HistoryPanel,HistoryComparison} from "./AiHistory";

const base={entryMm:[4.5,3,14],diameterMm:6,depthMm:9};
const info:SourceInfo={
  operation:"setDiameter",parameter:"secondRadius",unit:"mm",originalMm:6,valueMm:8,
  parameterOriginalMm:3,parameterValueMm:4,defaultMm:3,shared:false,
  impact:["所选成员"],preserve:["其余孔","入口与轴线"],
};
const review:Review={
  level:"L1",sourceInfo:info,materialChange:"removed",target:base,after:{...base,diameterMm:8},
  path:"part.py",patch:"- old\n+ new",memberKey:"A",volume:63*Math.PI,measured:63*Math.PI,
  warnings:[],count:2,toolLengthMm:10,restore:null,proof:{
    revision:"sha256:"+"a".repeat(64),reportDigest:"b".repeat(64),sceneDigest:"c".repeat(64),taskId:"foo",
  },
};
const show=(overrides:Partial<Review>={})=>render(h(ReviewPanel,{
  value:{...review,...overrides},controls:{} as Controls,pair:{} as Pair,side:"B",
  onSaving:()=>{},onRecovery:async()=>{},fail:()=>{},
}));
const head={versionId:"V2",headGeneration:5,manifestDigest:"hash"};
const catalogue:Catalogue={head,undoTarget:"V1",redoTarget:"V3",versions:[
  {versionId:"V0",restoredFrom:null,metadata:{parameters:{radius:3}}},
  {versionId:"V1",parentVersionId:"V0",restoredFrom:null,metadata:{parameters:{radius:4},sourceInfo:info}},
  {versionId:"V2",parentVersionId:"V1",restoredFrom:"V0",metadata:{parameters:{radius:3}}},
  {versionId:"V3",parentVersionId:"V2",restoredFrom:null,metadata:{parameters:{radius:5}}},
]};
const book:Notebook={head,revision:2,versions:{V1:{modelRevision:"sha256:"+"a".repeat(64),annotations:[
  {id:"n-1",text:"<img src=x> 加工注意",occurrenceKey:"part",localCadPointMm:[1,2,3],label_offset_local_mm:[1,3,1],anchor_world_mm_at_save:[2,2,2]}
]}}};

describe("A14 · source and measured dimensions",()=>{
  it("separates diameter from the actual input radius",()=>{
    const page=show();
    expect(page).toContain("Ø6 → Ø8 mm");
    expect(page).toContain("3 → 4 mm");
    expect(page).toContain("secondRadius");
    expect(page).toContain("其余孔");
    expect(page).toContain("已保存覆盖");
    expect(page).toContain("装配实参");
    expect(page).toContain("参数运行值");
    expect(page).toContain("data-ai-apply");
    expect(page).not.toContain("压盖");
  });
  it("displays a shared input and its restricted impact",()=>{
    const page=show({level:"L2",sourceInfo:{...info,shared:true}});
    expect(page).toContain("data-ai-shared");
    expect(page).toContain("所选成员");
  });
  it("shows a shallower blind hole as material addition",()=>{
    const page=show({sourceInfo:{...info,operation:"setDepth",originalMm:9,valueMm:7,
      parameterOriginalMm:9,parameterValueMm:7},materialChange:"added",after:{...base,depthMm:7},
      volume:18*Math.PI,measured:18*Math.PI});
    expect(page).toContain("实测增加");
    expect(page).toContain("9 → 7 mm");
    expect(page).toContain("data-ai-apply");
  });
  it.each([
    ["missing source",{sourceInfo:undefined}],
    ["same size",{sourceInfo:{...info,valueMm:6}}],
    ["wrong unit",{sourceInfo:{...info,unit:"cm"}}],
    ["missing impact",{sourceInfo:{...info,impact:[]}}],
    ["truncated",{sourceInfo:{...info,preserve:[""]}}],
    ["wrong diameter",{after:{...base,diameterMm:7.5}}],
    ["wrong remaining depth",{after:{...base,diameterMm:8,depthMm:8.95}}],
    ["wrong member",{after:{...base,diameterMm:8,entryMm:[3,4.5,14]}}],
    ["no measured volume",{measured:undefined}],
    ["invalid expected volume",{volume:NaN}],
    ["no source diff",{patch:""}],
  ] as [string,Partial<Review>][])("withholds confirmation for %s",(_name,overrides)=>{
    expect(incompleteChange({...review,...overrides})).not.toBe("");
    const page=show(overrides);
    expect(page).toContain("不能确认");
    expect(page).not.toContain("data-ai-apply");
  });
  it("makes both sides of a bore translation visible and rejects the wrong axis",()=>{
    const move:Partial<Review>={sourceInfo:{...info,axis:"X",operation:"moveBore",originalMm:4.5,valueMm:6.5},
      materialChange:"both",after:{...base,entryMm:[6.5,3,14]},addedVolumeMm3:review.measured};
    const page=show(move);
    expect(page).toContain("局部 X 4.5 → 局部 X 6.5");
    expect(page).toContain("实测增加");
    expect(page).toContain("实测移除");
    expect(page).toContain("data-ai-apply");
    expect(show({...move,after:{...base,entryMm:[6.5,4,14]}})).not.toContain("data-ai-apply");
    expect(show({...move,addedVolumeMm3:undefined})).not.toContain("data-ai-apply");
    expect(show({...move,materialChange:"removed"})).not.toContain("data-ai-apply");
    expect(show({...move,addedVolumeMm3:review.measured+1})).not.toContain("data-ai-apply");
  });
  it("checks plate thickness against a fixed base and unchanged locating hole",()=>{
    const thickness={sourceInfo:{...info,operation:"setThickness",originalMm:14,valueMm:16}};
    expect(show({...thickness,after:{...base,entryMm:[4.5,3,16]}})).toContain("影响整块板");
    expect(show({...thickness,after:base})).not.toContain("data-ai-apply");
    expect(show({...thickness,after:{...base,entryMm:[4.5,3,16],depthMm:10}})).not.toContain("data-ai-apply");
  });
});
describe("A14 · version history and ordinary note boundaries",()=>{
  it("lists both descendants and restored-from versions but never restores the current head",()=>{
    const page=render(h(HistoryPanel,{catalogue,book,locked:false,run:()=>{},reuse:()=>{}}));
    expect(page).toContain("恢复自 V0");
    expect(page).toContain("父版本 V1");
    expect(page).toContain("预览撤销至 V1");
    expect(page).toContain("预览重做至 V3");
    expect(page.match(/data-ai-restore=/g)).toHaveLength(3);
    expect(page).not.toContain('data-ai-restore="V2"');
    expect(page).toContain("转为修改草稿");
    expect(page).toContain("&lt;img");
    expect(page).not.toContain("<img");
    expect(page).not.toContain("data-ai-apply");
  });
  it("disallows restoring during unsaved edits",()=>{
    const page=render(h(HistoryPanel,{catalogue,book,locked:true,run:()=>{},reuse:()=>{}}));
    expect(page).toMatch(/data-ai-restore=[^>]+disabled/);
    expect(page).not.toContain("转为修改草稿");
  });
  it("compares selected historical values and includes that version's annotations",()=>{
    const page=render(h(HistoryComparison,{catalogue,version:"V1",book}));
    expect(page).toContain("3 → 4 mm");
    expect(page).toContain("加工注意");
    expect(page).not.toContain("转为修改草稿");
    expect(page).not.toContain("data-ai-apply");
  });
  it("rejects identical version IDs on changed generations or files",()=>{
    expect(sameHead(head,{...head})).toBe(true);
    expect(sameHead(head,{...head,headGeneration:7})).toBe(false);
    expect(sameHead(head,{...head,manifestDigest:"other"})).toBe(false);
    expect(sameHead(head,undefined)).toBe(false);
  });
  it("keeps unrecorded values distinct from zero and filters by notes, versions and parameters",()=>{
    expect(parameterDiff({offset:0,thickness:5},{thickness:5,radius:4})).toEqual([
      {key:"offset",from:0,to:undefined},{key:"radius",from:undefined,to:4},
    ]);
    expect(matchesHistory(catalogue.versions[1],"v1")).toBe(true);
    expect(matchesHistory(catalogue.versions[1],"secondRadius")).toBe(true);
    expect(matchesHistory(catalogue.versions[1],"加工",book.versions.V1)).toBe(true);
    expect(matchesHistory(catalogue.versions[1],"加工")).toBe(false);
  });
});
