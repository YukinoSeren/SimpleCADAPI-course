import { delta, operationName, type ChangeEvidence, type SourceInfo } from "@/lib/ai-change";

export function SourceDetails({info:s}:{info:SourceInfo}) {
  const rows=[
    ["默认值",s.defaultMm],["已保存覆盖",s.savedMm],
    ["装配实参",s.argumentMm],["参数运行值",s.parameterOriginalMm??s.originalMm],
  ] as const;
  return <div data-ai-source className="ai-source">
    <p><b>{operationName(s.operation)}参数</b>　<code>{s.parameter}</code></p>
    {s.operation!=="addBlindBore"&&s.operation!=="addCornerFillet"&&<dl className="ai-metrics">{rows.map(([label,n])=>
      <div key={label}><dt>{label}</dt><dd>{typeof n==="number"?n+" mm":"无"}</dd></div>
    )}</dl>}
    {typeof s.parameterOriginalMm==="number" && typeof s.parameterValueMm==="number" && <p>参数调整　{s.parameterOriginalMm} → {s.parameterValueMm} mm</p>}
    {s.shared && <p className="ai-note" data-ai-shared>此参数由多个成员共用。请核对所选成员和保留项。</p>}
    <p data-ai-impact><b>影响范围</b>　{s.impact.join("、")}</p>
    <p data-ai-preserve><b>保持不变</b>　{s.preserve.join("、")}</p>
  </div>;
}

export function ChangePanel({evidence:e}:{evidence:ChangeEvidence}) {
  const s=e.sourceInfo!;
  const hole=s.operation==="setDiameter"||s.operation==="setDepth";
  const direction=e.materialChange??e.materialDirection;
  const added=direction==="added";
  return <div className="ai-report">
    <strong data-ai-delta>{delta(s)}</strong>
    {s.operation==="addBlindBore"&&s.newBore&&e.after&&<div data-ai-new-bore>
      <p>以所选孔心 ({e.target.entryMm.join(", ")}) mm 为基准，原孔保持不变。</p>
      <p>局部 X 偏移 {s.newBore.offsetMm[0]} mm，Y 偏移 {s.newBore.offsetMm[1]} mm。</p>
      <p>新孔心 ({e.after.entryMm.join(", ")}) mm，从同一上表面垂直向下。</p>
    </div>}
    {s.operation==="addCornerFillet"&&<p data-ai-fillet>沿板厚 {s.plateThicknessMm} mm 对单条外侧竖边倒圆角。所选孔定位板件，孔的位置、孔径与深度保持不变。</p>}
    {s.operation==="setRibWidth"&&s.ribAfter&&<p data-ai-rib>
      筋中心 ({s.ribAfter.centerMm.join(", ")}) mm，筋长 {s.ribAfter.lengthMm} mm，高 {s.ribAfter.heightMm} mm。两侧对称调整。
    </p>}
    {s.operation==="setSlotWidth"&&s.slotAfter&&<p data-ai-slot>
      通槽中心 ({s.slotAfter.centerMm.join(", ")}) mm，槽长 {s.slotAfter.lengthMm} mm。
      保持贯通，板厚 {s.slotAfter.depthMm} mm。
    </p>}
    {s.operation==="moveBore"&&e.after&&<p data-ai-dimensions>
      孔心 ({e.target.entryMm.join(", ")}) → ({e.after.entryMm.join(", ")}) mm。
      保持 Ø{e.after.diameterMm} mm，深 {e.after.depthMm} mm。
    </p>}
    {s.operation==="setThickness"&&<p className="ai-note">影响整块板。定位孔的孔口高度 {e.target.entryMm[2]} → {e.after?.entryMm[2]} mm，孔径与孔深不变。</p>}
    {hole && e.after && <p data-ai-dimensions>修改后 Ø{e.after.diameterMm} mm，孔深 {e.after.depthMm} mm。局部孔心 ({e.after.entryMm.join(", ")}) mm。</p>}
    <SourceDetails info={s}/>
    <p data-ai-volume>实测{added?"增加":"移除"} {Math.abs(e.measured).toFixed(4)} mm³，预期 {Math.abs(e.volume).toFixed(4)} mm³。</p>
    {direction==="both"&&<p data-ai-added>
      {typeof e.addedVolumeMm3==="number"?"实测增加 "+e.addedVolumeMm3.toFixed(4)+" mm³，":""}
      预期增加 {Math.abs(e.volume).toFixed(4)} mm³。
    </p>}
    <p>可在同一视口切换 A、B，用“测量”复核尺寸。</p>
    <details><summary>查看源码差异 · {e.path}</summary><pre>{e.patch}</pre></details>
  </div>;
}
