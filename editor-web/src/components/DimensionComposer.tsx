import {useState} from "react";
import {Button} from "@/components/ui/button";

const names:Record<string,string>={
  setDiameter:"扩大所选孔直径",setDepth:"改变所选盲孔深度",moveBore:"沿局部轴移动所选孔",
  addCornerFillet:"给矩形板一条竖边倒圆角",setRibWidth:"保持中心调整矩形筋厚",setThickness:"固定底面改变整块板厚",setSlotWidth:"保持中心调整矩形通槽宽度",addBlindBore:"以所选孔为基准新增盲孔",
};
const help:Record<string,string>={
  setDiameter:"保留孔深、位置和其他孔。共用参数需能证明只修改当前成员。",
  setDepth:"以孔口为起点，保留孔径与其他孔。",
  moveBore:"仅沿一个局部轴移动，孔径与孔深不变。",
  setThickness:"所选孔用于定位板件。调整影响整块板，底面固定。",
  addCornerFillet:"选择板件局部 X、Y 方向交会处的外侧竖边。整条边按输入半径倒圆角。",
  setRibWidth:"所选孔用于定位板件。板上必须只有一条可核实的矩形筋，保留中心、高度与长度。",
  setSlotWidth:"所选孔用于定位板件。板上必须只有一个可核实的矩形通槽，保留槽长、中心和贯通。",
  addBlindBore:"新孔从同一上表面垂直向下。按局部方向填写与所选孔心的距离，至少填一轴，留空的轴不偏移。",
};
const labels:Record<string,string>={setDiameter:"目标直径",setDepth:"目标孔深",setThickness:"目标板厚",
  addCornerFillet:"圆角半径",setRibWidth:"目标筋厚",setSlotWidth:"目标槽宽",moveBore:"移动距离",addBlindBore:"新孔直径"};

type Dimensions={size:string;depth:string;x:string;y:string;axis:"X"|"Y";signX:"正"|"负";signY:"正"|"负"};
const blank:Dimensions={size:"",depth:"",x:"",y:"",axis:"X",signX:"正",signY:"正"};
const valid=(v:string)=>/^(?:0|[1-9][0-9]{0,2})(?:\.[0-9]{1,3})?$/.test(v)&&Number(v)>0;

// Compose editable local text. No API request, geometry inference or dimension defaults.
export function compose(action:string,d:Dimensions){
  if(!valid(d.size))return "";
  const size=d.size+"毫米";
  switch(action){
    case "setDiameter":return "把这个孔直径改成"+size+"，深度和其他孔都不变";
    case "setDepth":return "孔深改成"+size+"，直径不变";
    case "setThickness":return "把板厚改成"+size+"，底面不变";
    case "addCornerFillet":return "将这块板局部X"+d.signX+"Y"+d.signY+"角的竖边倒R"+size+"圆角";
    case "setRibWidth":return "把这块板的筋厚改成"+size+"，筋中心不变";
    case "setSlotWidth":return "把这块板的通槽宽度改成"+size+"，槽中心不变";
    case "moveBore":return "把这个孔沿局部"+d.axis+(d.axis==="X"?d.signX:d.signY)+"方向移动"+size;
    case "addBlindBore":{
      if(!valid(d.depth)||(!d.x&&!d.y)||(d.x&&!valid(d.x))||(d.y&&!valid(d.y)))return "";
      const offsets=[d.x&&"X"+d.signX+"向偏移"+d.x+"毫米",d.y&&"Y"+d.signY+"向偏移"+d.y+"毫米"];
      return "以这个孔为基准，沿局部"+offsets.filter(Boolean).join("，")+"，新增直径"+size+"深"+d.depth+"毫米的盲孔";
    }
    default:return "";
  }
}

type Props={features:string[];value:string;fill:(text:string)=>void};
export function DimensionComposer({features,value,fill}:Props){
  const [action,setAction]=useState("");
  const [data,setData]=useState(blank);
  const supported=Object.keys(names).filter(key=>features.includes(key));
  const request=compose(action,data);
  const number=(key:"size"|"depth"|"x"|"y",name:string)=><label>{name} (mm)
    <input inputMode="decimal" autoComplete="off" value={data[key]} maxLength={7} data-ai-size={key}
      onChange={e=>setData({...data,[key]:e.target.value})}/>
  </label>;
  const sign=(axis:"X"|"Y")=>{
    const key=axis==="X"?"signX":"signY";
    return <label>{axis} 方向
      <select value={data[key]} data-ai-sign={axis} onChange={e=>setData({...data,[key]:e.target.value})}>
        <option value="正">正向</option><option value="负">负向</option>
      </select>
    </label>;
  };
  if(!supported.length)return null;
  return <details className="ai-compose" data-ai-compose>
    <summary>按尺寸填写要求</summary>
    <select aria-label="建模操作" data-ai-action value={action}
      onChange={e=>{setAction(e.target.value);setData(blank)}}>
      <option value="">选择操作…</option>
      {supported.map(key=><option value={key} key={key}>{names[key]}</option>)}
    </select>
    {action&&<>
      <p>{help[action]}</p>
      <div className="ai-fields">
        {action==="moveBore"&&<>
          <label>局部轴<select data-ai-axis value={data.axis}
            onChange={e=>setData({...data,axis:e.target.value==="Y"?"Y":"X"})}>
            <option value="X">X</option><option value="Y">Y</option>
          </select></label>{sign(data.axis)}
        </>}
        {action==="addCornerFillet"&&<>{sign("X")}{sign("Y")}</>}
        {action==="addBlindBore"&&<>
          {sign("X")}{number("x","X 偏移")}
          {sign("Y")}{number("y","Y 偏移")}
        </>}
        {number("size",labels[action])}
        {action==="addBlindBore"&&number("depth","新孔深度")}
      </div>
      <p>{request||"请填入大于零、小于 1000 的尺寸，最多三位小数。"}</p>
      <Button variant="outline" size="sm" data-ai-fill disabled={!request||request===value} onClick={e=>{
        if(value.trim()&&!window.confirm("替换现有要求？仍需另行预览和确认。"))return;
        const box=e.currentTarget.closest("details");
        fill(request);
        if(box)box.open=false;
      }}>填入要求</Button>
      <p>只会填入文字。点击“立即预览”后，系统才会核对模型与尺寸。</p>
    </>}
  </details>;
}
