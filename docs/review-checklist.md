# 课程项目 PR 验收清单

## 功能 PR

- 在 PR 中注明认领节点、改动范围、复核人、复现命令和实际结果。共享接口的写入方和顺序按[开发流程](开发流程.md#4-制定路线图与任务状态)登记。
- 前端检查使用 Node.js 22。在仓库根目录执行 `npm --prefix editor-web ci`、`npm --prefix editor-web run typecheck` 和 `npm --prefix editor-web test`。GitHub Actions 的 `Editor web checks` 执行同一组命令。
- Python 检查使用项目锁文件。执行 `uv sync --locked --group dev`，再运行 `uv run pytest test tests -q`。涉及真实编辑器内核的改动还需通过 `Editor end to end`。
- 修改正式剖切或测量接口时，同步更新[共用 JSON Schema](../src/simplecadapi/contracts/inspection-http-1.schema.json)、[TypeScript 契约](../editor-web/src/lib/inspection-contracts.ts)和[双端样例](../test/fixtures/inspection-contracts.json)。样例覆盖有效回包、旧绑定、缺失或不一致的回显与结构化错误。分别运行 `npm --prefix editor-web test -- src/lib/inspection-contracts.test.ts` 和 `uv run pytest test/test_inspection_contracts.py -q`。
- 正式接口的新字段用 `snake_case`。相机、命中与显示矩阵等前端接口使用 TypeScript 契约。修改公共点击入口时，运行 `npm --prefix editor-web test -- src/lib/useInspectionTools.test.ts`，确认一次点击只交给当前接收方。

## P0 课程交付验收

功能 PR 执行其节点对应的用例。在同一拟交付提交复跑以下范围，记录输入、步骤和实际结果，通过后将 `course/integration` 指向该提交。每项细节以[课程项目工作清单](course-project-tasks.zh-CN.md)为准。

| 验收范围 | 样例和可观察结果 |
| --- | --- |
| 拆解 | 两件装配只移动指定零件。两轮步进、回退和复位后都回到初始装配位置。 |
| 剖切 | 同场景的圆管显示内外闭合轮廓，切面移出后轮廓消失，另一个零件保持完整。连续拖动只显示最后位置的结果。 |
| 测量与校核 | 方块、圆孔、平板分别验收 20 mm、10 mm、8 mm，误差均不超过 0.01 mm。核对合格、超差和清除结果。 |
| 批注、记录与 PNG | 两条批注保持锚定。重开同版本后恢复视角和可编辑批注，拒绝错版本记录，并实际打开导出的 PNG。 |
| 五步联演 | 在 U 形电机连杆装配依次拆解、剖切、测量校核、批注并保存 JSON/PNG、复位并重开导入。提交联演结果、可导入 JSON 和示例 PNG。 |

## P1 后续增强

本轮分级草案将发布回执自动对账、重启后拆解步数恢复、生产端二次冷运行和同绑定交错导入的故障注入列入 P1。团队确认后登记到对应节点和验收入口。
