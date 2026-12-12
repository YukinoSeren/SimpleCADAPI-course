# 三维测量与尺寸校核现有代码分析

课程模块负责人为 zjc。源码基线为 `389d430667679d5fda3188956b023542aa4237f2`。本文记录默认代码模式下与三维测量有关的现有行为、样例结果和待验证问题，供完整模块设计讨论引用。范围以课程清单中的两顶点距离、圆边直径、平行平面间距和尺寸校核为起点。[课程项目工作清单](course-project-tasks.zh-CN.md) · [组员独立设计说明](组员独立设计说明.md)

三种测量所需的解析几何均可由现有内核接口提供，视口已有顶点、边和面的拾取入口。要把这些能力用于测量，仍需处理选中对象与装配实例的对应、查询结果与模型版本的对应，以及标注、清除和校核交互。

## 1. 从预览到实体查询

1. `compile_preview` 构建零件预览和实例节点。预览包含三角网格、边线段、拓扑顶点及索引映射。`encode_preview` 分别写出面分组、边分组、顶点编号和节点放置。节点编号来自装配路径，同一零件定义的不同实例可以共享实体编号。[预览构建](../src/simplecadapi/scene/preview.py#L265) · [预览编码](../src/simplecadapi/scene/preview.py#L428)
2. `SceneView.pick` 根据选择模式用射线拾取。面按三角形索引查分组，边按线段索引查分组，顶点按点云下标查 `vertexEntityIds`。拾取结果包含 `nodeId`、`entityId`、选择模式和可用的实体资料。代码模式的实时预览先建立只有编号和类型的实体条目，几何字段初始为空。[视口拾取](../editor-web/src/scene/scene-view.ts#L200) · [实时预览实体条目](../editor-web/src/scene/renderer/brep-renderer.ts#L911)
3. `App.handlePick` 接收拾取结果。普通选区用 `nodeId + entityId` 区分对象，缺少属性时发送 `entity.info`。服务端保留请求中的 `node_id`，调用 `MarimoKernel.entity_info`，由内核查询最近一次预览的实体，再广播结果。收到详情后，检查器展示属性，代码模式会用 `selection.set` 将普通选区写入笔记本的选择单元。草图选面和建模操作已有各自的点击分发路径。[点击分发](../editor-web/src/App.tsx#L570) · [选区同步](../editor-web/src/App.tsx#L649) · [消息处理](../src/simplecadapi/editor/server.py#L1317) · [内核调用](../src/simplecadapi/editor/kernel.py#L685) · [最近预览](../src/simplecadapi/runtime/live.py#L477)

**边筛选和最终命中可能不一致。** 边拾取先筛出允许拾取的候选边，用该候选做遮挡判断，随后又从原始命中列表取第一条边。当前实时预览的实体属性为空，接缝和退化标记也无法参与这一轮筛选。普通孔口圆边和相邻直线边已在浏览器确认可分别选中。[边筛选及最终命中](../editor-web/src/scene/scene-view.ts#L181) · [预览实体属性](../editor-web/src/scene/renderer/brep-renderer.ts#L936)

**旧回包可覆盖重算后的几何资料，已在浏览器复现。** `entity.info` 等待项与普通选区的属性更新都按 `entityId` 匹配，内核也仅凭该编号查最近一次预览。现有请求和回包没有请求编号或场景版本。第 4 节记录了预览换代后同一编号的半径被旧回包覆盖的过程。[回包处理](../editor-web/src/App.tsx#L447) · [查询等待项](../editor-web/src/App.tsx#L491) · [模型切换](../editor-web/src/App.tsx#L334)

## 2. 各测量类型可复用的数据

| 测量 | 现有数据 | 计算含义与边界 |
| --- | --- | --- |
| 两顶点距离 | `geometry.type` 为 `point`，`position` 为 CAD 毫米坐标 | 将两点分别变换到同一装配坐标系，再取直线距离。同一实体编号在不同实例上可以代表两个不同位置。 |
| 圆边直径 | `geometry.type` 为 `circle`，包含 `center`、`radius`、`normal` 和 `x_direction` | 直径为 `2 × radius`。直线、椭圆和样条有各自的几何类型。圆边查询没有返回弧段参数范围，若功能要区分整圆和圆弧，需要额外依据。 |
| 平行平面间距 | `geometry.type` 为 `plane`，包含位于平面上的 `origin` 和 `normal` | 同一坐标系下可用法向判断平行并求垂直间距，反向法向也可能平行。有限面片横向错开时，面片最近距离与无限平面的垂直间距可能不同，课程样例需要补充能区分两者的情形。 |

[实体几何查询](../src/simplecadapi/scene/preview.py#L521) · [曲面与曲线类型](../src/simplecadapi/scene/compiler.py#L1008) · [圆边字段](../src/cpp/bindings/python/bind_sdk_compat.cpp#L335)

`measure_entity_relation_rdescriptor` 可以核对几何关系。它接受 BRep 模型编号，例如 `face:0`，并返回有限实体之间的最近距离、最近点及平行等关系。编辑器的编号形如 `entity/<零件定义>/face/<拓扑编号>`，若走这条接口，需要核对实体编号映射和实例放置。二维草图的 `measure` 处理草图约束，SDK 的 `check_tolerance` 处理表达式的公差传播。课程校核要求将单次读数与输入的设计尺寸比较，显示带符号的偏差，并按 `abs(实测值 − 设计尺寸) ≤ 允许偏差` 判定。编辑器侧的数值输入、临界值和展示精度仍待设计。[BRep 几何关系查询](../src/simplecadapi/inspect/brep/queries.py#L371) · [二维草图测量](../editor-web/src/lib/sketch.ts#L510) · [SDK 公差校核](../src/simplecadapi/params/tolerance.py#L1523)

## 3. 装配、剖切与标注

- **装配坐标。** `compile_preview` 组合嵌套实例放置，为节点写出原点和三根轴。`entity_info` 描述零件局部几何，渲染器将 CAD 毫米和坐标轴转换成视口坐标。`modelVertices` 与 `faceFrameMm` 使用屏幕所绘几何及当前节点变换。如果把 `explode_rassembly` 返回的装配重新编译为预览，节点放置会包含拆解位移。跨件测量按课程要求使用实际装配姿态，因此需要保有拆解前的实例放置。[装配放置](../src/simplecadapi/scene/preview.py#L299) · [坐标转换](../editor-web/src/scene/cad-three.ts#L11) · [视口几何辅助函数](../editor-web/src/scene/scene-view.ts#L264) · [拆解算子](../src/cpp/src/product/ops_explode.cpp#L85)
- **剖切可见性。** 基线拾取检查对象可见性与射线遮挡。若剖切只作用于渲染，射线仍可能命中被裁掉的原始几何。[视口拾取](../editor-web/src/scene/scene-view.ts#L200)
- **显示与清除。** `SceneView` 能构造点、边、面高亮。`SceneLayerHost` 可按节点锚定图层对象，`SceneLabel` 可随相机更新 HTML 文字的位置。整份预览替换时清除高亮，网格细化时重建高亮。尺寸线、读数、校核结果和待处理点选何时清除，需要按不同事件确认。若后来要求截图保留测量读数，现有 `snapshotPng` 只抓取渲染画布，HTML 文字需要单独处理。[高亮与几何细化](../editor-web/src/scene/scene-view.ts#L75) · [实体高亮](../editor-web/src/scene/scene-view.ts#L345) · [节点锚定](../editor-web/src/scene/layers/layer-host.ts#L252) · [文字标签](../editor-web/src/components/scene/SceneLabel.tsx#L7) · [PNG 截图](../editor-web/src/scene/renderer/brep-renderer.ts#L1350)

## 4. 已运行的验证

在课程仓库根目录，用本机已安装的 SDK `2.3.0.post1` 的 Python 执行 `python -B -m unittest discover -s test -p test_scene_preview.py -v`，11 项通过，覆盖实体查询、嵌套装配放置和预览与场景包的一致性。在同一 SDK 环境下使用本机已有的 pytest，执行 `pytest -q -p no:cacheprovider test/test_inspect_brep_queries.py test/test_preview_lod.py` 对应的测试，27 项通过。这两组专项测试使用 SDK 自带的 `simplecadapi._cpp.occt` 绑定，外部 `OCP` 无须安装。[预览测试](../test/test_scene_preview.py) · [BRep 查询测试](../test/test_inspect_brep_queries.py) · [预览细化测试](../test/test_preview_lod.py)

以下样例均由现有接口编译预览。使用 `encode_preview` 和 `decode_preview_header` 取得实体编号，再用 `entity_info` 读取几何字段。样例计算在独立调用中完成，未经过浏览器操作。

| 样例 | 操作 | 观察结果 |
| --- | --- | --- |
| 边长 20 mm 的方块 | 取同一条棱的两个顶点，计算坐标距离 | 20 mm |
| 直径 10 mm 的通孔 | 在 `20 × 20 × 8 mm` 板上切出通孔，分别对两端圆边取 `2 × radius` | 两端均为 10 mm |
| 厚度 8 mm 的平板 | 读取上下两面的平面点和法向，比较沿板厚方向的位置 | 8 mm |
| 通孔预览网格细化 | 用 `refine_preview` 细化同一零件，比较细化前后的点、边、面编号集合 | 32 个编号一致 |
| 同定义的两个方块实例 | 沿装配 X 轴错开 30 mm，查询同一个顶点编号，分别应用两个节点的放置 | 两个节点共享该实体编号，变换后的顶点距离为 30 mm |
| 同一装配的拆解结果 | 用 `explode_rassembly` 沿 X 轴只移动右侧方块，分别编译原装配、拆解结果和原装配 | 同编号顶点的两实例距离依次为 30.00、87.45、30.00 mm。若把拆解结果的节点姿态用于计算，测量值会随展示位移变化。 |
| 横向错开的平行面 | 取一块 `2 × 2 × 1 mm` 方块的顶面 `z = 1`，以及另一块从 `(5, 0, 5)` 起建的同尺寸方块底面 `z = 5` | 查询判定两面平行，有限面片最近距离为 5 mm。两无限平面的垂直间距为 4 mm。 |
| U 形电机连杆装配 | 运行课程示例笔记本，编译装配预览，查询上件的边并筛出解析圆 | 可查到 Ø2.7 mm、Ø5 mm 等圆边。 |

[课程样例与验收值](course-project-tasks.zh-CN.md#zjc--三维测量与尺寸校核) · [U 形电机连杆示例](../examples/u_link_motor_mount/u_link_motor_mount.py)

两个 Ø2.7 mm 盲孔口的圆心位于装配坐标 `(-12, 2.5, 0)` 和 `(12, 2.5, 0)`，对应预览拓扑编号 `edge_403` 和 `edge_396`。孔口圆边的 X 范围分别为 `[-13.35, -10.65]` 和 `[10.65, 13.35]` mm，因此两个孔口分处 `x = 0` 平面两侧。[上件盲孔建模](../examples/u_link_motor_mount/u_link.py#L98) · [孔口所在平面](../examples/u_link_motor_mount/dimensions.py#L79)

### 默认代码模式的浏览器实测

用 SDK 自带的 `sca edit` 在临时目录打开一块居中开孔的 `20 × 20 × 8 mm` 板。孔半径为 5 mm，板底和板顶在 `z = 0` 和 `z = 8`。通过 Playwright 在 Chromium 中点选，渲染使用 WebGL2 后备。以下实体编号采用该样例的 `entity/measure-plate/` 前缀。

| 操作 | 检查器或笔记本中的实际结果 |
| --- | --- |
| 用「顶点」依次点同一条上边的两个端点 | `vertex/vertex_5` 和 `vertex/vertex_6` 的位置为 `(10, −10, 8)` 与 `(10, 10, 8)`，由返回坐标得到 20 mm。 |
| 用「边」点上孔口，再点外侧直边 | `edge/edge_9` 返回 `circle`，半径 5 mm。`edge/edge_8` 返回 `line`，长度 20 mm。 |
| 用「面」从初始视角点击上表面和侧面，再向下旋转两个 45° 后点击底面 | 上表面 `face/face_2`、侧面 `face/face_5`、底面 `face/face_4` 均返回 `plane`。上下表面法向相反，沿法向相隔 8 mm。侧面法向与上表面法向垂直。 |
| 点模型外的空白处 | 原检查器选区消失，笔记本选择单元变为 `selected_item = []`。 |

另做了受控回包延迟复现。浏览器点选半径 5 mm 的孔边，将内核返回的 `entity.info` 暂存在 Playwright 的 WebSocket 测试拦截器中。把临时笔记本的孔半径改成 4 mm，等视口完成重算，再选同一孔边。新回包的编号仍是 `entity/measure-plate/edge/edge_9`，检查器先显示半径 4 mm。放行原先暂存的回包后，检查器改为半径 5 mm，视口仍显示较小的新孔。测试仅改变消息交付顺序，两个数值均由实际内核生成。[回包匹配代码](../editor-web/src/App.tsx#L447)
