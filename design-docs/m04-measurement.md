# M-04 的点击归属、读数和退出帧

2026-12-22，zjc。依据 [任务卡](../docs/冲突评审/节点任务/M-04.md)、[工具与验收约定](../docs/冲突评审/03-方案与验收.md) 及 [测量设计](../docs/designs/zjc.md)。基线为课程主线 `9ff2a074`。S-05 与 IA-04 可以独立合入，下面是 M-04 提供的接入方式。两个面板尚待各自作者接线。

## 一个视口的输入

`SceneView.dispatchViewportClick` 在普通选择前读取一个接收槽。M-03 的测量组件在 effect 清理时直接置空该槽，若批注先安装就会丢失回调。测量自己的 Esc 也看不到剖切拖动状态。保留原视口入口和相机控制，由 App 每个实例创建一个 `InspectionSwitch`。只有它能写 `setInspectionTool`，只有它注册检查工具的全局按键。剖切是否显示由剖切模块维护。

| 接入位置 | 行为 |
| --- | --- |
| App 的测量按钮 | 放孔等待时先同步关闭对话框，卸载 HolePlacer 并释放临时图形、指针监听，不提交新孔。其余建模或草图操作阻止启动检查工具。 |
| M-04 的 `tools.activateMeasurement` | 点击只调用一次 `pickMeasurementCandidates`，按 M-03 确认顺序消费候选。多候选时 Esc 先取消候选，再按退出。 |
| IA-04 的启动操作 | 调用 `tools.activateAnnotation({ onHit, onExit, editing })`。onHit 接收原始 InspectionHit，空白由 inspectionHitReceiver 消费。editing() 查询实时文字输入状态。onExit() 同步收尾本工具。 |
| S-05 的面板挂载 | 调用 `tools.registerSection({ pointerId, cancelDrag, onKeyDown })`，卸载时调用返回函数。pointerId() 返回接管的指针编号或 null。cancelDrag 接收 escape、blur 或 pointercancel，由 qfy 负责恢复已提交平面、作废待发任务及消费后续松手。onKeyDown 接收键盘事件，处理后返回 true。 |

激活操作与挂载操作分开。激活返回本次专用退出函数，卸载或用户退出时只调用该函数。切换时先撤销旧身份，断开回调，再调用旧工具的 onExit，最后安装新接收方。旧回调、旧退出函数与重放的 effect 均不能影响新身份。回调只管理本工具，不在 onExit 中发起新激活。各模块不再直接设置或清空接收槽。

按键依次检查已处理事件、输入法与输入控件（含代码编辑器和模态框）、手柄、建模及草图、当前检查工具、剖切面板，未接管时保留普通编辑器行为。手柄负责从按下开始独占指针序列。公共入口额外拦住取消后落回画布的同编号松手，下一次按下可复用指针编号。持续剖切不影响普通选择、Ctrl/Cmd、测量或批注。

## 查询与标注

| 核对点 | M-04 的处理 |
| --- | --- |
| 页面已应用的模型 | 只读订阅 PreviewStateStore。就绪门关闭，或服务实例、激活代、内核代、绑定改变时清空。即使网格字节未变也生效。完整场景更换清掉旧命中，局部细化不清。 |
| 操作数 | 仅使用确认的 candidate.hit，经 isHitCurrent、bindingId 和候选身份校验后交 inspectionMeasureOperand。一个顶点或面等待补选。 |
| 迟到成功和失败 | 每次激活创建会话。清除、退出、重选先作废本次请求再取消传输。回包需仍由本次会话持有，并与实时身份、请求号和有序操作数一致。重试时保留可用项。 |
| 正式读数与校核 | 数值、单位和装配锚点都取自 POST /api/measure。仅三种尺寸可校核。将实测数值的无损十进制表示、设计值与允许偏差统一为整数刻度，先比较后显示。切换读数或实体即撤下上一项判定。 |
| 裁切 | sectionKeepsEntity 返回 false 才按裁除移出选区。null 时复查实例、定义和实体身份，保留仍匹配的命中，几何更新后再查。锚点单独调用 keepsPoint。 |
| 同帧投影 | 按 E-05 当前帧以 R · D · B⁻¹ · F 将装配毫米锚点转为显示世界米，再投影为 CSS 像素。跨件显示变换不同时撤下连线，保留装配读数；复位后恢复。覆盖层不参加拾取。 |

## IA-05、IA-06 只读交接

调用 App 内的 `measurement.readCleanup()` 获取冻结快照。字段为 `session`、`status`、`frame`。画布的 `data-measurement-cleanup` 同步提供诊断副本。不要把按钮触发时刻、计时器或者上次渲染当作清理完成。

- `never` 表示当前视口尚未开启测量。
- `active` 表示正在测量，即使已清空选区也须先退出。
- `pending` 表示已退出，仍需等清理呈现。退出同步撤下标注并作废请求，Viewport 重建普通高亮后由父组件订阅下一次 onFramePresented 并 requestFrame。
- `clean` 携带本次首次清理帧的 FrameIdentity，后续相机帧不会改写它。消费方核对 session、viewportGeneration 及目标帧号不早于清理帧，另按目标帧检查当前绑定及各层就绪。重启测量立即撤销旧凭据。

## 提交与复核

1. `docs(measure): define the M-04 handoff and evidence boundary`
2. `feat(inspection): give one owner the viewport receiver and Escape`
3. `feat(measure): bind each query to confirmed hits and a live session`
4. `feat(measure): project assembly dimensions and track the first clean frame`
5. `feat(measure): connect selection, readouts and decimal checks in the editor`
6. `test(measure): cover tool ownership, request races and dimensional boundaries`
7. `fix(inspection): release either receiver when the model closes`
8. `test(inspection): exercise model removal during annotation`

在 editor-web 运行 npm run typecheck、npm test 和 npm run build。专项文件为 inspection-switch、useMeasurementSelection、measure-session、measure-check、measure-visibility、measure-cleanup 和 measure-layer 的测试。独立回归使用批注和手柄回调替身，联验时由各面板作者再验真实输入、拖动、恢复和轮廓。实机样例、临界值、截图和时序按任务卡交给 qfy。
