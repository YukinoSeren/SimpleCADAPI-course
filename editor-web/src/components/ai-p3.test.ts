import {createElement as h} from "react";
import {renderToStaticMarkup as render} from "react-dom/server";
import {describe,expect,it} from "vitest";
import {screenAngles} from "./LocalAxes";
import {compose,DimensionComposer} from "./DimensionComposer";
import {ReviewPanel,type Review} from "./AiReview";
import type {Controls,Pair} from "@/lib/ai-preview";

const fields={size:"5.1",depth:"4",x:"12",y:"2.5",axis:"X",signX:"负",signY:"正"} as const;
const base={diameterMm:6,depthMm:9,entryMm:[4,-1,14]};
const newBore={offsetMm:[-12,2.5],diameterMm:5.1,depthMm:4};
const source={operation:"addBlindBore",parameter:"新增孔",shared:false,unit:"mm",
  originalMm:0,valueMm:5.1,impact:["新孔"],preserve:["基准孔"],newBore};
const after={diameterMm:5.1,depthMm:4,entryMm:[-8,1.5,14]};
const volume=Math.PI*5.1**2;
const review:Review={sourceInfo:source,target:base,after,level:"L3",patch:"diff",path:"a.py",
  memberKey:"new",toolLengthMm:5,count:1,materialChange:"removed",measured:volume,volume,
  restore:null,warnings:[],proof:{taskId:"a",revision:"sha256:"+"a".repeat(64),reportDigest:"b".repeat(64),sceneDigest:"c"}};
const show=(custom:Partial<Review>={})=>render(h(ReviewPanel,{value:{...review,...custom},
  controls:{} as Controls,pair:{} as Pair,side:"B",fail:()=>{},onSaving:()=>{},onRecovery:async()=>{}}));

describe("P3 · local direction from the displayed camera",()=>{
  it("uses CSS y downward, updates for rotation and withholds unclear directions",()=>{
    expect(screenAngles([4,2],[6,2],[4,0])).toEqual([0,-90]);
    expect(screenAngles([4,2],[4,4],[6,2])).toEqual([90,0]);
    expect(screenAngles([4,2],[6,2],[5,2])).toBeNull();
    expect(screenAngles([4,2],[4,2],[4,0])).toBeNull();
    expect(screenAngles([4,2],[6,2],null)).toBeNull();
  });
});

describe("P3 · editable dimensions",()=>{
  it("offers only enabled operations and never preselects feature values or submits",()=>{
    const page=render(h(DimensionComposer,{features:["setDepth","addBlindBore"],value:"",fill:()=>{throw Error()}}));
    expect(page).toContain("新增盲孔");
    expect(page).toContain("盲孔深度");
    expect(page).not.toContain("沿局部轴移动");
    expect(page).not.toContain("data-ai-submit");
    expect(page).not.toContain("data-ai-size");
  });
  it.each(["","-2","0","3.0001","1e2","1.3mm","1000","a -> 7","9，其他孔不变"])("rejects invalid size %s",size=>{
    expect(compose("addBlindBore",{...fields,size})).toBe("");
  });
  it("keeps units, directions and the selected datum explicit",()=>{
    expect(compose("addBlindBore",fields)).toBe("以这个孔为基准，沿局部X负向偏移12毫米，Y正向偏移2.5毫米，新增直径5.1毫米深4毫米的盲孔");
    expect(compose("addBlindBore",{...fields,x:""})).toContain("沿局部Y正向偏移2.5毫米");
    expect(compose("addBlindBore",{...fields,x:"",y:""})).toBe("");
    expect(compose("addCornerFillet",fields)).toBe("将这块板局部X负Y正角的竖边倒R5.1毫米圆角");
    expect(compose("setThickness",fields)).toContain("底面不变");
    expect(compose("setRibWidth",fields)).toContain("筋中心不变");
    expect(compose("setSlotWidth",fields)).toContain("槽中心不变");
    expect(compose("moveBore",fields)).toContain("X负方向移动5.1毫米");
    expect(compose("setDiameter",fields)).toContain("深度和其他孔都不变");
    expect(compose("setDepth",fields)).toContain("直径不变");
  });
});

describe("P3 · validate report before offering confirmation",()=>{
  it("distinguishes the locating hole from a newly drilled bore",()=>{
    const page=show();
    expect(page).toContain("新孔心 (-8, 1.5, 14)");
    expect(page).toContain("原孔保持不变");
    expect(page).toContain("Ø5.1 mm · 深 4 mm");
    expect(page).toContain("data-ai-apply");
    expect(page).not.toContain("Ø6 →");
  });
  it.each([
    ["wrong height",{after:{...after,entryMm:[-8,1.5,13]}}],
    ["wrong position",{after:{...after,entryMm:[-8,1,14]}}],
    ["wrong volume",{volume:5,measured:5}],
    ["missing offset",{sourceInfo:{...source,newBore:undefined}}],
    ["wrong operation level",{level:"L1"}],
  ] as [string,Partial<Review>][])("withholds confirmation on %s",(_name,custom)=>{
    expect(show(custom)).not.toContain("data-ai-apply");
  });
  it("verifies the selected corner, radius, thickness, volume and anchor before allowing filleting",()=>{
    const f={corner:[-1,1],radiusMm:3};
    const sourceInfo={...source,newBore:undefined,parameter:"corner_radius",operation:"addCornerFillet",valueMm:3,fillet:f,plateThicknessMm:14};
    const volume=14*9*(1-Math.PI/4);
    const ok={sourceInfo,volume,measured:volume,after:base};
    expect(show(ok)).toContain("局部 X负 Y正角 · R3 mm");
    expect(show(ok)).toContain("data-ai-apply");
    for(const changed of [{...f,corner:[1,0]},{...f,corner:[1]},{...f,radiusMm:8},undefined]){
      expect(show({...ok,sourceInfo:{...sourceInfo,fillet:changed}})).not.toContain("data-ai-apply");
    }
    expect(show({...ok,sourceInfo:{...sourceInfo,plateThicknessMm:13}})).not.toContain("data-ai-apply");
    expect(show({...ok,level:"L1"})).not.toContain("data-ai-apply");
    expect(show({...ok,materialChange:"added"})).not.toContain("data-ai-apply");
    expect(show({...ok,after})).not.toContain("data-ai-apply");
  });
  it("rejects off-center ribs or a change to height, direction or datum",()=>{
    const a={centerMm:[1,2],lengthMm:13,widthMm:3,heightMm:9,baseZMm:4};
    const b={...a,widthMm:5};
    const sourceInfo={...source,newBore:undefined,parameter:"rib",operation:"setRibWidth",originalMm:3,valueMm:5,ribBefore:a,ribAfter:b};
    const rib:Partial<Review>={after:base,sourceInfo,level:"L1",volume:234,measured:234,materialChange:"added"};
    expect(show(rib)).toContain("两侧对称调整");
    expect(show(rib)).toContain("data-ai-apply");
    for(const changed of [{...b,centerMm:[2,2]},{...b,heightMm:8},{...b,baseZMm:1},undefined]){
      expect(show({...rib,sourceInfo:{...sourceInfo,ribAfter:changed}})).not.toContain("data-ai-apply");
    }
    expect(show({...rib,materialChange:"removed"})).not.toContain("data-ai-apply");
  });
  const old={centerMm:[-2,4],lengthMm:16,widthMm:4,depthMm:14,through:true};
  const next={...old,widthMm:6};
  const slotSource={...source,newBore:undefined,parameter:"slot",operation:"setSlotWidth",originalMm:4,valueMm:6,slotBefore:old,slotAfter:next};
  const slot={sourceInfo:slotSource,level:"L1",after:base,volume:448,measured:448};
  it("shows a through slot only for consistent centers, dimensions, material and locating bore",()=>{
    expect(show(slot)).toContain("保持贯通");
    expect(show(slot)).toContain("data-ai-apply");
    for(const changed of [{...next,through:false},{...next,centerMm:[1,4]},{...next,lengthMm:15},undefined]){
      expect(show({...slot,sourceInfo:{...slotSource,slotAfter:changed}})).not.toContain("data-ai-apply");
    }
    expect(show({...slot,after})).not.toContain("data-ai-apply");
    expect(show({...slot,materialChange:"added"})).not.toContain("data-ai-apply");
  });
});
