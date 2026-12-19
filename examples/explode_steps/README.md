# 分步拆解演示（E-06）

两份可直接打开的拆解演示，均使用 `simplecadapi.explode` v1 方案。位移为装配根坐标系下的 CAD 毫米。编辑器从 notebook 同目录读取同名 `<stem>.explode.json`，见 [设计 3.3](../../docs/designs/zxr.md)。

| 演示 | 模型入口 | 拆解配置 | 装配 ID | 唯一一步 |
|---|---|---|---|---|
| 两件 | [`pair.py`](pair.py) | [`pair.explode.json`](pair.explode.json) | `pair` | `move-lid`：`["lid"]` 平移 `[20, 0, 0]` mm |
| U 形装配 | [`../u_link_motor_mount/u_link_motor_mount.py`](../u_link_motor_mount/u_link_motor_mount.py) | [`../u_link_motor_mount/u_link_motor_mount.explode.json`](../u_link_motor_mount/u_link_motor_mount.explode.json) | `u-link-motor-mount-assembly` | `reveal-body`：`["shell"]` 平移 `[0, -45, 0]` mm |

`pair` 由同一个 2 mm 方块的两个实例组成：`base` 位于 `(0,0,0)`，`lid` 位于 `(3,0,0)`，视口里两者共用同一份几何。U 形装配沿用现有零件和装配；下壳的结合面在 y = 7.5 mm，向 -Y 移开 45 mm 后露出上件底面和两根 boss。

**已知限制**：`pair.py` 里的方块用 notebook 内联的 `make_part_rpart` 构造，这类装配只能单独打开，不能作为子 notebook 被其他 notebook 通过 `scad.use` 复用。原因是 SDK 的装配定义投影要求每个组件都带有 PartDefinition/AssemblyDefinition，而 `u_link_motor_mount.py` 的零件来自 `scad.use` 子 notebook，满足这一要求。`scad.use("examples/explode_steps/pair.py")` 会抛出 `TypeError`。这不影响 `sca edit` 和本演示。

## 打开

在仓库根目录执行（源码版）：

```sh
uv run sca edit examples/explode_steps/pair.py
uv run sca edit examples/u_link_motor_mount/u_link_motor_mount.py
```

页面默认进入代码模式。视口下方的拆解栏显示「装配态 0/1」，可点「下一步」「上一步」「复位拆解」（界面为英文时是 Next step、Previous step、Reset explode），也可以聚焦拆解栏后用 ←/→/Home 键操作。

## 验证

- `test/test_explode_examples.py`：无头运行两份 notebook，编译成视口实际绘制的预览，按编辑器的读取方式（`plan_for_model`）核对方案：装配 ID、只移动指定实例、位移值，以及 U 形下壳移开后与上件的间隙。
- [`verify/browser_check.py`](verify/browser_check.py)：启动真实的 `sca edit` 和浏览器，按 E-06 P0 验收。每个样例固定相机，连做两轮「下一步 → 上一步 → 下一步 → 复位」，并录屏。逐帧读取呈现帧的位姿，确认动画沿直线、不回退，其他实例始终保持原位。每次操作后通过 `SceneView.inspectionPose(nodeId)` 读回装配矩阵 B、显示矩阵 D 和模型根 R，核对 D − B 等于计划位移，且两轮完全一致。U 形装配还会记录同一外壳孔口在初始、移开和复位三个姿态下的实例键、局部锚点和显示位置。输出包括录屏、JSON 和 `report.md` 位置表；[`verify/report.md`](verify/report.md) 是一次运行结果。

```sh
# 需要 Playwright + Chromium，以及已构建的 editor-web（npm run build）
uv run python examples/explode_steps/verify/browser_check.py --out /tmp/e06-evidence
```

软件 GPU（SwiftShader）下，每帧光栅化约需 200 ms CPU，动画过渡中呈现的中间帧数会随之减少。脚本因此默认每步之后等待 6 s（`--rest-ms`）。是否平滑按「每个呈现位姿都在直线上且不回退」判定，中间帧数只记录不作门槛。
