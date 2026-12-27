# IA-05 复验 07 的版本与相机校验

2026-12-26，基于 [#43](https://github.com/YukinoSeren/SimpleCADAPI-course/pull/43) 的 `6198411c`。为加快进度，zjc 接手本轮修补和后续开发，邀请原作者 llk 复核增量。原任务的交付范围见 [IA-05](../docs/冲突评审/节点任务/IA-05.md)。

## 决定与依据

| 复验时的现象 | 采用的处理 | 未采用的处理及原因 |
|---|---|---|
| 只改子件声明的 lot.txt，父装配仍取得 A1，版本已等于冷开 A2 | 保留每个子件的声明输入，刷新受影响的初始化模块。执行成功且原内核空闲后才采纳重载前的清单 | 仅重跑 use 单元会复用模块初始化时读到的值。提前更新清单会在重载失败时留下错误版本 |
| 点选 lid 写入选择单元并运行全部后仍返回 409 | 确认写入、执行状态、内核、setup 和单元内容，只更新后续发布所用的入口源码摘要 | 每次重跑都采信当前磁盘清单会连同未经执行的外部修改一起采信 |
| 合法暂隐点和限幅后重合的相机目标被同样处理 | 限幅后独立验证视线、向上方向和目标投影。请求前和提交前各查一次 | 拒绝所有 w ≤ 0 的点会使合法的眼平面批注失去冷开能力。目标退化应指向 camera.target |

检查记录的 JSON 格式、正式版本接口及绑定契约保持不变。原本的预览计数不参与正式版本判断。继续由 E-02b 验证稳定模型版本。缓存清理失败或等待超时后保留待刷新文件，在下次依赖编辑时重试。不会补做已被拒绝的保存或导入。

## 复核路径

1. 父装配通过 scad.use 读取子件，子件的本地模块在导入时读取声明输入。保持几何不变，把批号从 1 改成 2，核对实际零件名、热更新版本和冷开 A2。导入 A1 应保留原批注，导入 A2 应恢复新批注。设置 `SCA_EDITOR_E2E=1` 后可执行 `test/test_editor_child_inputs.py` 中的真实内核测试。
2. 用默认实体模式打开 pair.py，点 lid，等选择单元写回，按 Esc 并运行所有单元。建立批注后连续保存，冷开相同源码，验证冷热会话互导。另测执行错误、超时、未确认写入和等待期间发生外部修改。
3. 保留原生 36° 双批注文件作对照，只改 `camera.target[0]` 为 `6e14`。先添加现场批注并拆开一步，再导入。原文件应能读回，坏文件应保留现场。另用 U 形装配检查测量和剖切仍在。

本地 Chrome 的 WebGL2 和 WebGPU 均完成上述验证。点选的 8 次冷热会话得到相同的稳定版本。10 份眼平面原件均能冷开，12 次异常相机输入均在清理前被拒。Windows 编辑器套件剩余的端点文件清理失败在同一 master 上独立复现。

## 提交顺序

1. `docs(inspection): record the IA-05 revision and camera checks`
2. `fix(editor): refresh child imports before accepting changed inputs`
3. `test(editor): check child input reloads and failed cache invalidation`
4. `fix(editor): associate confirmed selection writes with the next publication`
5. `test(editor): check selection writes against the revision route`
6. `fix(inspection): validate the clamped sightline independently of hidden anchors`
7. `test(inspection): cover degenerate targets before and after revision checks`
