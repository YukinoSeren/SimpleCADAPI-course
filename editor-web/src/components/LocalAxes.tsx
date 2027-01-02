import {useEffect,useState} from "react";
import {frameLocalCadToClientCss} from "@/scene/presented-frame";
import type {Controls} from "@/lib/ai-preview";

type Point=readonly [number,number];
type Axes=readonly [number,number];

// Project in CSS pixels. Near edge-on, avoid a misleading direction as the axes converge.
export function screenAngles(o:Point|null,x:Point|null,y:Point|null):Axes|null{
  if(!o||!x||!y)return null;
  const dx=x[0]-o[0],dy=x[1]-o[1],ex=y[0]-o[0],ey=y[1]-o[1];
  const a=Math.hypot(dx,dy),b=Math.hypot(ex,ey);
  if(!(Math.min(a,b)>.12*Math.max(a,b))||Math.abs(dx*ey-dy*ex)<.18*a*b)return null;
  return [Math.round(Math.atan2(dy,dx)*180/Math.PI),Math.round(Math.atan2(ey,ex)*180/Math.PI)];
}
function Arrow({axis,angle}:{axis:string;angle:number}){
  const label=["右","右下","下","左下","左","左上","上","右上"][(Math.round(angle/45)+8)%8];
  return <span title={axis+" 正向在屏幕上朝"+label}>
    <svg viewBox="0 0 24 24" width="22" height="22" role="img" aria-label={"朝"+label}>
      <path transform={"rotate("+angle+" 12 12)"} d="M3 12 H21 M15 6 L21 12 L15 18"
        stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round"/>
    </svg>{axis} 正向
  </span>;
}
type Props={viewRef:Controls["viewRef"];nodeId:string;bindingId:string;center:number[]};
export function LocalAxes({viewRef,nodeId,bindingId,center}:Props){
  const [axes,setAxes]=useState<Axes|null>(null);
  useEffect(()=>{
    const engine=viewRef.current?.engine;
    if(!engine)return;
    const update=()=>{
      const frame=engine.presentedFrame;
      const [x,y,z]=center;
      const next=frame&&frame.binding?.bindingId===bindingId&&frame.binding.bindingStatus==="ready"
        &&frame.explode?.settled!==false?screenAngles(
          frameLocalCadToClientCss(frame,nodeId,[x,y,z]),
          frameLocalCadToClientCss(frame,nodeId,[x+1,y,z]),
          frameLocalCadToClientCss(frame,nodeId,[x,y+1,z])):null;
      setAxes(old=>old?.[0]===next?.[0]&&old?.[1]===next?.[1]?old:next);
    };
    update();
    return engine.onFramePresented(update);
  },[viewRef,nodeId,bindingId,center]);
  return <div data-ai-axes className="ai-axes">
    {axes?<>孔心局部轴 <Arrow axis="X" angle={axes[0]}/><Arrow axis="Y" angle={axes[1]}/></>:
      "请转动视角，让孔口正对屏幕以查看局部 X、Y 方向。"}
  </div>;
}
