# qfy · 交互剖切模块设计稿

## 1. 模块基本信息

- **模块名称、负责人及默认复核人**：交互剖切；负责人 `qfy`，默认复核人 `zxr`，集成负责人 `zjc`。功能分支 `feature/section-view`，设计分支 `design/qfy`。
- **共同设计基线（`master`）**：上游源码基线 `389d430667679d5fda3188956b023542aa4237f2`。当前团队 `master`（`7792d480`）相对该基线仅新增课程协作文档与 [zxr 设计稿](zxr.md)，SDK、内核与前端源码与基线一致。
- **对应优化目标**：用户在默认代码模式编辑器的三维视口中检查带孔、槽或空腔的零件（以及装配中的单个零件）时，能够选中目标零件，边拖动剖切平面边实时定位内部结构，并在停下来时看清该位置由几何内核算出的真实截面轮廓；同时不裁切场景内的其他零件，且裁掉部分的隐藏边不会被误点。本模块保持[课程项目工作清单](../course-project-tasks.zh-CN.md)中的既定目标、独立样例与四条通过条件不变，仅在交互细节上补充“可隐藏辅助剖切框以便清洁截图”和“内壁背面区分着色”以提升可读性与联调体验。
- **预期成果**：
  - 默认代码模式编辑器中提供单零件交互剖切功能（目标零件绑定、X/Y/Z 法向切换、一键翻转保留侧、位置滑块/数值输入，以及视口内可拖动法向箭头与可隐藏半透明辅助平面框）；
  - 拖动时实时局部裁剪目标零件（面、宽边与环境光遮蔽同步裁剪），其余零件保持完整；
  - 松手后由几何内核计算目标零件在该位置的精确截面轮廓并叠加显示在切口处，连续快速拖动仅显示最后位置的轮廓，平面移出实体后轮廓消失；
  - 剖切开启时屏蔽目标零件裁除侧的面、边与顶点拾取，允许点选剖开后露出的内部可见孔口圆边，切换模型或退出剖切时自动重置临时状态；
  - 交付独立样例（圆管 + 同一场景的另一零件）的尺寸、平面方向、复现步骤、剖切截图，以及 U 形电机连杆装配的联合验收证据。

参考文档：[课程项目工作清单](../course-project-tasks.zh-CN.md) · [四人开发规则](../course-parallel-development-rules.zh-CN.md) · [开发流程](../开发流程.md) · [组员独立设计说明](../组员独立设计说明.md)

---

## 2. 现有代码分析

### 2.1 当前实现（按调用顺序）

1. **预览编译与内核实体缓存**：编辑器的无头 marimo 内核执行笔记本后，经 [compile_preview](../../src/simplecadapi/scene/preview.py#L265) 生成 [PreviewScene](../../src/simplecadapi/scene/preview.py#L96)，并在 [live.py](../../src/simplecadapi/runtime/live.py#L115) 缓存为 `_last_preview`。其中 `scene.nodes` 保存每个实例的 `node_id`、`part_key` 与装配放置 `placement`，`scene.solids[part_key]` 保存对应的原生实体。现有查询入口（如 [preview_entity_info](../../src/simplecadapi/runtime/live.py#L477)）直接从 `_last_preview` 读取，由后端服务 [server.py](../../src/simplecadapi/editor/server.py#L1991) 通过 [MarimoKernel.execute](../../src/simplecadapi/editor/kernel.py#L771) 驱动。
2. **两个现有几何截面能力**：
   - [inspect_section_rdescriptor](../../src/simplecadapi/inspect/brep/queries.py#L704)：基于 OpenCASCADE `BRepAlgoAPI_Section` 做平面-实体精确求交，再用 [_section_contours](../../src/simplecadapi/inspect/brep/queries.py#L594) 将交线拼接为轮廓，返回每个轮廓的 `closed`、`samples_3d`、`samples_2d`、`area`、`nesting_depth` 及 `role`（`material` / `hole`）；平面不与实体相交时返回空轮廓且不抛异常。
   - [_section_loops](../../src/simplecadapi/dxf_engine/views.py#L70) 与 [_cut_near_half](../../src/simplecadapi/dxf_engine/views.py#L37)：先构造大长方体执行 `BRepAlgoAPI_Cut` 布尔求差再提取共面环，面向离线工程图出图；平面未切到实体时直接抛 `ValueError`，开销明显高于平面求交。
3. **前端 WebGPU 渲染与批处理**：[BRepRenderer](../../editor-web/src/scene/renderer/brep-renderer.ts#L322) 使用 Three.js `0.186.1` 的 `WebGPURenderer`、`MeshStandardNodeMaterial` 与宽边材质 [LineMaterial](../../editor-web/src/scene/fat-lines.ts#L44)（继承 `Line2NodeMaterial`）。模型根节点 `modelRoot` 绕 X 轴旋转 `+90°`，配合 [CAD_TO_GLTF](../../editor-web/src/scene/cad-three.ts#L11) 将 CAD 毫米坐标映射为视口内 CAD 轴向、单位为米的世界坐标。渲染管线在 [setupPostprocessing](../../editor-web/src/scene/renderer/brep-renderer.ts#L382) 中执行主画面（4x MSAA，含面/边/覆盖层）与环境光遮蔽（单采样 `FACE_LAYER`）两遍渲染；同几何多实例在 [rebuildInstances](../../editor-web/src/scene/renderer/brep-renderer.ts#L843) 中合批为 `InstancedMesh` 与合并宽边，预览宽边共享同一个 `previewEdgeMaterial`。面材质由 [materialFor](../../editor-web/src/scene/cad-three.ts#L48) 创建，实体默认 `THREE.FrontSide`。
4. **覆盖层、拾取与截图**：[SceneLayerHost](../../editor-web/src/scene/layers/layer-host.ts#L190)（入口 [layerHostFor](../../editor-web/src/scene/layers/layer-host.ts#L363)）在 `OVERLAY_LAYER` 上管理独立于 `modelRoot` 的叠加图层，支持按 `{ nodeId }` 锚定跟随零件变换，不被环境光遮蔽变暗，且随画布一起进入 [SceneView.snapshotPng](../../editor-web/src/scene/scene-view.ts#L472) / [BRepRenderer.snapshotPng](../../editor-web/src/scene/renderer/brep-renderer.ts#L1350)。点击事件经 [SceneView.pick](../../editor-web/src/scene/scene-view.ts#L200) 射线检测后交给 [App.tsx 的 handlePick](../../editor-web/src/App.tsx#L570)。仓库内已存在可直接参考的 3D 单轴拖拽句柄 [PressPullHandle](../../editor-web/src/components/PressPullHandle.tsx#L15) 与半透明平面片 [WorkplanePatches](../../editor-web/src/components/WorkplanePatches.tsx#L39)。

### 2.2 对设计说明点名问题的基线核实

1. **已有查询接受怎样的平面和模型？**
   - `inspect_section_rdescriptor` 接受 `BRepModel | TopoDS_Shape | str | Path`，以及由毫米坐标点 `origin` 和非零法向 `normal` 定义的无限平面。
   - **基线实测确认**：在 `compile_preview` 产物中，`scene.solids[node.part_key]` 存放的是**零件局部 CAD 毫米坐标系**下的实体，装配偏移与旋转单独记录在 `node.placement` 中。例如将圆管以 `Placement(origin=(10, 5, 0))` 放入装配时，`scene.solids[part_key]` 的包围盒仍为 `[-20, -20, 0] ~ [20, 20, 60]` mm。
2. **松手时返回的轮廓怎样与当前所选零件对应？**
   - 不能直接拿世界平面去切 `scene.solids[part_key]`，否则带平移或旋转的装配零件会切偏。正确做法是**以目标零件局部 CAD 毫米平面 `(localOriginMm, localNormal)` 作为剖切状态的唯一真实来源（SSOT）**：初始化或拖动交互将世界位移换算并写回局部平面 `(o_l, n_l)`，渲染层再经目标节点当前显示矩阵 `M_display(nodeId)` 实时派生世界裁剪平面 `(o_w, n_w)`，同步驱动 GPU 裁剪面、拾取过滤平面与 3D 辅助框。内核端直接用 `(o_l, n_l)` 对 `scene.solids[part_key].wrapped` 调用 `inspect_section_rdescriptor`，再把返回的零件局部 `samples_3d`（经 `cadPointToGltf` 转为局部 glTF 米）绘制在 `SceneLayerHost` 锚定 `{ nodeId }` 的覆盖层中。实测带 90° 旋转和平移 `(100, 20, 10)` mm 的圆管往返平面误差为 `0.00000000 mm`；当 `zxr` 执行拆解平移或复位改变 `M_display(nodeId)` 时，锚定轮廓自动跟随，GPU 裁剪面、拾取平面与辅助框同步由同一局部平面重新派生，无需重算内核。

### 2.3 问题及原因

| 问题 | 现状与目标的差距 | 源码或实验证据 | 状态 |
| --- | --- | --- | --- |
| 编辑器无交互剖切入口与后端截面路由 | 默认代码模式无剖切控件，[server.py](../../src/simplecadapi/editor/server.py#L2389) 无截面轮廓查询端点 | 源码审查 `server.py` 与 `App.tsx` | 已核实 |
| WebGPU 渲染器不支持传统 WebGL `localClippingEnabled` | 本地安装的 `three@0.186.1` `build/three.webgpu.js` 中 `localClippingEnabled` 出现次数为 0，不能沿用 WebGL 旧写法；WebGPU 使用 `ClippingGroup` 分组裁剪 | 本地检索 `editor-web/node_modules/three/build/three.webgpu.js`（`ClippingGroup` 位于第 91954 行） | 已核实 |
| 共享材质与合批会导致误裁其他零件 | [rebuildInstances](../../editor-web/src/scene/renderer/brep-renderer.ts#L843) 将重复实例合批，且所有节点共享 `previewEdgeMaterial`；若直接裁剪会影响其他实例或触发 Three.js WebGPU 共享材质缓存错乱 | 源码审查 `brep-renderer.ts`；Three.js Issues `#31708`、`#31779` | 已核实（浏览器双后端实机表现待验证） |
| 剖开后实体背面不可见 | [materialFor](../../editor-web/src/scene/cad-three.ts#L48) 对闭合实体默认 `THREE.FrontSide`，剖开圆管会因背面剔除而显得透空 | 源码审查 `cad-three.ts` 第 52 行 | 已核实 |
| 复杂装配共面/交接处可能出现 `open` 轮廓 | 基线实测 `u_link` 上件在 `z=0` 产生 1 条闭合 + 4 条开放轮廓、`y=2.5` 产生 2 条闭合 + 13 条开放轮廓，且与 `connection_tolerance` 无关；若前端只画 `closed=true` 会漏边 | 本地基线探针实测（见 7.2 节） | 已核实 |
| 射线拾取无视裁剪平面且边拾取存在二次查找缺陷 | [SceneView.pick](../../editor-web/src/scene/scene-view.ts#L200) 未按裁剪面过滤交点，会命中已裁掉的隐藏边或被裁掉的近处外壳遮挡内部孔口；第 237 行在校验 `candidate` 后重新用 `hits.find(...)` 取边 | 源码审查 `scene-view.ts` 第 205–240 行 | 已核实 |

### 2.4 现有依赖

- **本模块调用谁**：后端调用 `live._last_preview`、`inspect_section_rdescriptor`、`MarimoKernel.execute`；前端调用 `BRepRenderer`、`SceneView`、`SceneLayerHost`、`cadPointToGltf`、`LineSegments2`、`TransformControls` 及默认代码模式的浮动面板布局。
- **谁调用或依赖本模块**：`zjc`（三维测量）依赖剖切态可见性/半空间信息屏蔽裁除侧几何；`llk`（检查记录与 PNG）依赖剖切画面与轮廓保留在导出 PNG 中，且导入 JSON 时需复位剖切；`zxr`（分步拆解）与本模块共享目标节点退出合批及显示矩阵约定。

---

## 3. 技术优化方案

### 3.1 外部方案调研与路线选择

结合对开源 Web CAD/BIM 引擎（`three-cad-viewer`、`Chili3D`、`Online3DViewer`、`three-mesh-bvh`、Autodesk APS Viewer、xeokit、That Open Engine、Speckle、Babylon.js、VTK.js）、工业 CAD（Onshape、SolidWorks、Fusion、FreeCAD、Shapr3D、Plasticity）及 Three.js / OpenCASCADE 社区的调研，对两条核心路线做如下取舍：

1. **截面轮廓与切口表达对比**
   - **纯 GPU 模板缓冲封口（Stencil Cap，`three-cad-viewer` / `webgl_clipping_stencil`）**：拖动 60 FPS 但拿不到精确矢量轮廓，且与本项目 4x MSAA + GTAO 双 pass 叠加极易出现深度/渲染顺序冲突 → **不采用**。
   - **前端 `three-mesh-bvh` 三角网求交抽边**：纯前端响应快，但精度受限于三角网格细分（圆管切出的是折线而非解析圆），不符合“几何内核计算的截面轮廓”要求 → **不采用**。
   - **内核布尔切分（`BRepAlgoAPI_Cut` / `dxf_engine._cut_near_half`）**：耗时高、移出实体易报错，且改变原实体拓扑影响测量 → **不采用**。
   - **选定方案：双阶段混合架构（拖动期 GPU 单零件局部裁剪 + 松手期异步调用 `inspect_section_rdescriptor` 内核轮廓）**。既保证拖动定位 60 FPS 流畅度，又直接复用项目现成的 OpenCASCADE 精确求交，零 C++ 内核改动，不破坏原实体拓扑。

2. **WebGPU 单零件实时裁剪机制对比**
   - **WebGL `renderer.localClippingEnabled + material.clippingPlanes`**：在 `three.webgpu.js` 中不存在 → **淘汰**。
   - **首选方案：`three/webgpu` 原生 `ClippingGroup` + 目标退出合批 + 克隆独立材质 + TSL `frontFacing` 内壁区分着色**。核验 `three.webgpu.js` 的 `ClippingContext.projectPlanes` 与 `ClippingNode.setupDefault` 可知，`THREE.Plane(n_w, -dot(n_w, o_w))` 保留 `dot(n_w, r - o_w) >= 0`，与 [zxr 设计稿](zxr.md) 统一约定的半空间符号完全一致；`MeshStandardNodeMaterial` 与 `Line2NodeMaterial` 均走 `NodeMaterial.setupClipping`，且 `scenePass` 与 GTAO `facePass` 均渲染 `this.threeScene`，单节点挂入 `ClippingGroup` 即可让面、宽边与 AO 同步裁剪，同时确保其余零件和 `OVERLAY_LAYER` 上的轮廓与批注完全不受影响。
   - **兜底备选方案：TSL 片元丢弃（`positionWorld.dot(uNormal).add(uConstant).lessThan(0).discard()`）**。已核验本仓库安装的 `three@0.186.1` `three.tsl.js` 内置全部所需符号；若 S-02 实机测试在 WebGPU / WebGL2 双后端遇到 `ClippingContext` 缓存异常（Three.js Issue `#33575`），可平滑切换至克隆材质上的 TSL uniform 裁剪，不阻塞交付。

### 3.2 拟采用的方法（以一次完整用户操作为例）

1. **进入与选定目标零件**：用户在默认代码模式打开浮动「剖切」面板（默认自动绑定当前已选中的零件，也支持在面板下拉列表选择当前场景中的单个零件，如圆管或 `u_link` 上件）。剖切状态以**目标零件局部 CAD 毫米平面 `(localOriginMm, localNormal)` 为唯一状态源**，开启剖切或切换轴向时自动居中吸附到目标零件局部包围盒中点（例如圆管自动落在局部 `z = 30 mm`、`u_link` 上件自动落在局部 `x = 0`），并支持随时双击滑块或点击「居中」一键回中点。开启时渲染层仅向**剖切专属的退批集合**（与 `zxr` 拆解退批集合按原因独立维护、在 `rebuildInstances` 取并集，互不覆盖）登记该 `nodeId` 并触发一次重排，克隆其面材质（切为 `THREE.DoubleSide` 并用 `frontFacing` 叠加内壁区分色）与宽边材质，将目标节点移入 `modelRoot` 下专属的 `ClippingGroup`；其余零件留在原处保持完整。
2. **拖动实时定位与微交互体验（60 FPS，零后端请求）**：
   - 用户可通过面板滑块、数值框，或直接在视口中拖动复用 [PressPullHandle](../../editor-web/src/components/PressPullHandle.tsx#L15) 模式的单轴法向箭头（配合 [WorkplanePatches](../../editor-web/src/components/WorkplanePatches.tsx#L39) 风格的半透明辅助框，标为不可拾取且提供像 Speckle 一样的「隐藏辅助框」开关便于清洁截图）移动剖切平面；滑块范围自动取目标零件沿局部法向的包围盒区间并向两端各外扩 15%（至少 5 mm），方便滑出实体。
   - **精细微调与顺滑反馈**：拖动滑块或 3D 箭头时，**按住 `Shift` 进入 1/10 灵敏度（0.1 mm 级）精细模式**并轻微高亮滑块轨道作提示；悬停滑块或数值框支持滚轮微步进（普通 1 mm，按 `Shift` 0.1 mm）；拖动 3D 箭头时在视口旁复用 [SceneLabel](../../editor-web/src/components/scene/SceneLabel.tsx#L17) 显示随动坐标小标签（如 `Z = 30.0 mm`），无需转头盯侧栏；面板激活时支持单键快捷操作（`F` 翻转保留侧、`X`/`Y`/`Z` 切轴、`Esc` 关闭剖切）。
   - **一键正视剖面（Look Normal To）**：面板提供「正视剖面」按钮，复用 [CameraRig](../../editor-web/src/scene/camera-rig.ts#L16) 在约 300 ms 内平滑补间相机至正对当前世界剖切法向（锁定合理上方向防止画面倒置），既免去手动拧视角，也避免瞬切造成空间迷失。
   - **局部平面同步与拖动期竞态作废**：任何剖切参数变化（进入拖动 `done=false`、切目标零件、切轴向、翻转，或模型预览版本变更）都会**立即递增前端 `requestSeq`、调用 `AbortController.abort()` 作废在途旧请求、将 `contourStatus` 置为 `'idle'` 并立即清空旧轮廓**，从根源杜绝上一轮松手的慢请求在新一轮拖动中途返回时误绘旧轮廓。拖动期间每帧仅更新局部平面并经 `M_display(nodeId)` 同步派生世界平面 `(o_w, n_w)`，刷新 `ClippingGroup.clippingPlanes[0]`、拾取过滤平面与辅助框/句柄；当 `zxr` 拆解步进或复位改变 `M_display(nodeId)` 时，也走同一同步路径刷新三者并通知订阅方，无需重算内核。
3. **松手计算精确截面轮廓、版本校验与队列控制**：
   - 用户松手（滑块 `pointerup`/`commit`、箭头 `done=true`、切换 X/Y/Z 法向、点击「翻转方向」、点击「居中」或输入回车；对滚轮微步进与连续按键叠加约 `120 ms` 短防抖合并）时，再次递增前端 `requestSeq`、中止上一条未完成的 `AbortController`、将 `contourStatus` 设为 `'pending'`，把目标 `nodeId`（联调期兼容 `occurrenceKey`）、零件局部 CAD 毫米平面 `(localOriginMm, localNormal)`、曲边采样参数（默认 `samples_per_edge=64` 或按弦高目标自适应加密）以及当前模型/预览版本标识发往 `POST /api/section/contours`；计算期间面板轻提示「计算截面中…」。
   - **后端排队控制**：由于前端 `AbortController` 只取消 HTTP 等待而不会中止已在 OpenCASCADE/marimo 线程中运行的求交，后端 `/api/section/contours` 在内核忙时采用**单槽最新覆盖（latest-wins coalescing）**：仅保留最新一条待执行请求并直接返回旧排队请求为已取消/过期，防止高频提交堆积拖垮内核。
   - 后端先核对模型/预览版本（若版本过期返回 `stale_model`），再从 `_last_preview` 找到对应零件的 `solid.wrapped`，调用 `inspect_section_rdescriptor` 返回全部轮廓（`contours[]`，含 `closed`、`role`、`area`、`samples_3d`）、`material_area` 与面积有效性标记 `area_valid`（仅当 `open_contour_count === 0 && closed_contour_count > 0` 时为 `true`，开放轮廓自身 `area` 为 `null`）。
   - 前端收包后必须同时满足 `requestSeq === latestSeq`、剖切仍开启、目标 `nodeId` 一致且当前模型/预览版本与请求一致，否则丢弃所有过期响应。若 `contours` 为空（平面移出实体），置 `contourStatus = 'empty'`、保持轮廓层为空并在面板温和提示「剖切面未与目标零件相交」；否则置 `contourStatus = 'ready'`，在 `SceneLayerHost` 锚定 `{ nodeId }` 的 `section-contour` 图层上用高对比度宽线（`LineSegments2`，不可拾取，并区分 `material` 外轮廓与 `hole` 内孔轮廓色调）**同时绘制所有 `closed` 与 `open` 轮廓的 `samples_3d`**。面板展示当前位置（mm）与内外环数量；当 `area_valid === true` 时展示截面积（mm²），当存在开放轮廓（`area_valid === false`）时明确显示「截面积：不适用（含开放轮廓）」，避免误导。
   - **失败行为**：目标节点不存在、法向为零向量、模型版本已失效、内核尚未就绪或请求异常时，后端返回明确 `4xx/5xx` 与结构化 `error_code`，前端置 `contourStatus = 'error'`、保留当前 GPU 裁剪画面、清空轮廓并在面板内联提示原因，不崩溃也不残留旧轮廓。
4. **剖切态拾取过滤**：
   - 视口维护由局部平面 `(localOriginMm, localNormal)` 经 `M_display(nodeId)` 实时派生的单节点裁剪约束 `{ nodeId, planeWorld, epsilonWorld }`（`epsilonWorld = 1e-6 m = 0.001 mm`），保留判据 `s(p) = dot(n_w, p - o_w) + epsilonWorld >= 0`。
   - `SceneView.pick` 仅对 `hit.object.userData.nodeId === activeSectionTarget` 施加过滤，其他零件完全不拦截：
     - **面与遮挡（`Mesh`）**：先丢弃 `s(hit.point) < 0` 的交点再确定最近遮挡面 `meshHit`，确保被裁掉的近处外壳既点不到，也不挡住内部露出的孔口；
     - **顶点（`Points`）**：按 `hit.index` 从顶点缓冲读取真实世界坐标检查 `s(v_world) >= 0`；
     - **边（`LineSegments`）**：先在世界空间将线段 `(a, b)` 截断到保留半空间（两端均 `< 0` 丢弃；异号在 `t = s(a)/(s(a)-s(b))` 处截断负端），再对截断后线段计算射线最近距离并按遮挡筛选，最终直接返回通过筛选的 `candidate`（一并修正 `scene-view.ts` 第 237 行的二次查找问题）。
5. **关闭、换模型与外部复位**：关闭剖切、切换/重载模型或外部（如 `llk` 导入 JSON）统一调用 **`clearSectionClip()`**，同步递增 `requestSeq` 并取消在途请求、清空 `section-contour` 与辅助框图层、将目标节点移回 `modelRoot`、恢复原始面/边材质并释放克隆材质、**仅从剖切退批集合中移除该 `nodeId`**（若拆解仍持有该节点退批标记则保持退批），并触发 `onSectionClipChanged(null)`。

- **可选增强（不影响首版独立与联合验收底线，核心交付稳定后按余量追加）**：
  1. **裁除侧幽灵参考开关（Ghost Cutaway）**：可选以极低透明度（约 8%、不可拾取）保留被裁除半侧的外形轮廓，辅助理解内部孔腔与整件外廓的相对空间位置；
  2. **点选平面直接起剖（Click Face to Section）**：支持点击目标零件上的任意平面/斜面，直接按该面法向与位置建立非正交剖切平面。

### 3.3 优化前后对照

| 场景与输入 | 当前结果（基线 `389d4306`） | 优化后预期结果 |
| --- | --- | --- |
| 圆管 + 方块场景，选中圆管垂直轴线剖切 | 无剖切入口，无法查看内部壁厚与孔腔 | 仅圆管实时被裁开、内壁清晰可见，方块保持完整；松手后切口处显示内外两条精准闭合轮廓 |
| 剖切面移出圆管实体 | 无此行为 | 圆管恢复完整，截面轮廓立即消失 |
| 连续快速拖动剖切面 | 无此行为 | 拖动 60 FPS 流畅无卡顿，松手后仅显示最后一次位置对应的内核轮廓 |
| 剖切后点击裁除侧边与露出孔口 | 无剖切；若仅做视觉裁剪仍会误点隐藏边 | 裁除侧隐藏边点不到（返回 `null`），露出的内部圆孔边可准确命中 |
| 导出视口 PNG 截图 | 仅导出未剖切画面 | 导出 PNG 保留当前单零件裁剪效果与内核截面轮廓，且可隐藏辅助平面框 |

### 3.4 主要技术风险与应对

| 风险 | 触发条件与影响 | 最小验证与应对方案 |
| --- | --- | --- |
| `ClippingGroup` 在 WebGPU / WebGL2 双后端与 `Line2NodeMaterial` 或 GTAO 存在缓存差异 | 旋转相机或切目标时出现裁剪面漂移、宽边未裁或 AO 残影（参考 Three.js Issues `#31708`/`#31779`/`#33575`） | 在 S-02 交付前于真实 Chrome（WebGPU）及 `forceWebGL`（WebGL2）双模式实机验证；强制退出合批并克隆材质；若发现异常立即切换至 TSL `positionWorld` 片元丢弃兜底方案 |
| 复杂共面/倒角切口出现 `open` 轮廓或零面积擦边线 | 切到 `u_link` 端面/倒角交界时 `_section_contours` 返回开放折线 | 前端同时渲染 `closed` 与 `open` 轮廓，不因 `closed=false` 丢边；移出实体返回 0 边时清空显示 |
| 连续快拖或高频微调导致旧轮廓闪回与后端积压 | 复杂零件单次求交 40–90 ms；旧请求可能在新一轮拖动中途返回，且 `AbortController` 无法中止已在运行的 OCCT 计算 | 任何参数变化（含拖动 `done=false`）与模型版本变化均立即递增 `requestSeq` 并作废旧请求；收包双重校验 `requestSeq` 与模型版本；滚轮/按键加 `120 ms` 防抖，后端对排队请求做单槽最新覆盖（coalescing） |
| 拆解状态下的坐标对齐与退批状态冲突 | `zxr` 拆解移壳后对上件剖切，或剖切后再执行拆解，若世界平面不随显示矩阵更新会导致裁剪面与轮廓错位；共用扁平退批集合会导致退出剖切时误恢复已拆解零件合批 | 以零件局部 CAD 平面 `(localOriginMm, localNormal)` 为唯一状态源，节点显示矩阵变化时通过 `syncSectionTransform` 同步刷新 GPU 裁剪面、拾取过滤平面与辅助框/句柄；渲染器按原因独立维护 `explode` 与 `section` 退批集合并取并集 |

---

## 4. 预计代码修改范围

| 代码模块 | 文件路径 | 类或函数 | 修改类型 | 修改目的 | 潜在影响 | 修改范围确定程度 |
| --- | --- | --- | --- | --- | --- | --- |
| BRep 几何查询 | `src/simplecadapi/inspect/brep/queries.py` | `inspect_section_rdescriptor` | 只读复用 | S-01 计算单零件精确截面轮廓 | 无接口变更 | 已确定 |
| 实时预览状态 | `src/simplecadapi/runtime/live.py` | `_last_preview`；`preview_section_contours`（拟新增） | 修改 / 新增 | S-01 按 `node_id` 从当前预览取目标局部实体并调用截面查询 | 只读访问 `_last_preview`，不影响原有预览发布 | 已确定 |
| 编辑器截面逻辑 | `src/simplecadapi/editor/section.py`（拟新增） | `compute_section_contours`（拟新增） | 新增 | S-01 参数校验（非零法向、有限值、版本校验）、调用内核查询、曲边弦高采样控制及 `material_area`/`area_valid` 格式化 | 独立新模块，无旧调用方 | 已确定 |
| 内核驱动与服务 | `src/simplecadapi/editor/kernel.py`、`src/simplecadapi/editor/server.py` | `MarimoKernel.section_contours`（拟新增）、`create_app` 新增 `POST /api/section/contours` | 修改 | S-01 暴露只读截面查询 HTTP 端点及单槽最新覆盖排队控制 | 新增独立路由，不影响既有路由与 WS 协议 | 已确定 |
| 视口局部裁剪 | `editor-web/src/scene/section-clip.ts`（拟新增） | `SectionClipController`（拟新增） | 新增 | S-02 以局部平面为唯一状态源，封装 `ClippingGroup`、材质克隆/还原、`frontFacing` 内壁着色、世界平面派生与显示矩阵同步 | 独立模块，便于后续切换到 TSL 兜底 | 已确定 |
| 渲染器与视口 | `editor-web/src/scene/renderer/brep-renderer.ts`、`editor-web/src/scene/scene-view.ts` | `rebuildInstances`（独立退批集合）、`loadPreview`、`clearScene`、`setSectionClip` / `syncSectionTransform` / `clearSectionClip` / `getSectionClip` / `onSectionClipChanged`（拟新增） | 修改 | S-02 独立维护剖切退批集合、挂载单节点裁剪、响应显示矩阵同步更新并在换模/清理时复位 | 与 `zxr` 共享 `rebuildInstances` 退批入口，采用按原因分集避免互扰 | 已确定（共享符号待协调） |
| 宽边材质 | `editor-web/src/scene/fat-lines.ts` | `LineMaterial` | 只读复用（兜底时修改） | S-02 克隆目标宽边材质进 `ClippingGroup`；仅在触发 TSL 兜底时加裁剪 uniform | 默认不改，仅兜底路径修改 | 待实机确认（S-02 浏览器验证后定案） |
| 轮廓与辅助框层 | `editor-web/src/scene/section-contour-layer.ts`（拟新增）、`editor-web/src/scene/layers/layer-host.ts` | `SectionContourLayer`（拟新增）；`layerHostFor`（只读复用） | 新增 / 只读复用 | S-03 在 `OVERLAY_LAYER` 按 `{ nodeId }` 渲染内核闭合/开放轮廓线及可隐藏辅助平面框 | 独立图层，不进入拾取、不被 AO 变暗、自动进 PNG | 已确定 |
| 前端接口与状态 | `editor-web/src/lib/api.ts`、`editor-web/src/lib/section.ts`（拟新增） | `fetchSectionContours`、`SectionState`、请求序号与 `AbortController` 管理（拟新增） | 修改 / 新增 | S-03/S-05 管理剖切参数、包围盒范围映射、防抖与竞态丢弃 | 独立状态逻辑，方便写纯单元测试 | 已确定 |
| 剖切态拾取过滤 | `editor-web/src/scene/scene-view.ts`、`editor-web/src/scene/section-pick.ts`（拟新增） | `SceneView.pick`、`clipSegmentToHalfSpace`（拟新增） | 修改 / 新增 | S-04 过滤裁除侧的面/点、先截断跨面边线段再测距、修正边候选返回 | 与 `zjc`、`llk` 共用 `SceneView.pick`，需约定修改次序 | 已确定（与 `zjc` 评审协调次序） |
| 剖切交互界面 | `editor-web/src/components/SectionPanel.tsx`（拟新增）、`editor-web/src/components/SectionHandle.tsx`（拟新增）、`editor-web/src/App.tsx`、`editor-web/src/i18n/locales/zh-CN.json`；只读复用 `camera-rig.ts`、`SceneLabel.tsx` | 剖切控制浮窗（含居中、Shift 精细/滚轮步进、正视剖面、实时截面摘要、快捷键）、视口 3D 拖拽箭头与随动坐标标签、默认代码模式工具入口 | 新增 / 修改 / 只读复用 | S-05 提供顺滑完整的交互剖切体验及换模自动清理 | 与其他模块共用 `App.tsx` 顶栏/浮窗区与中文词条；`CameraRig` 与 `SceneLabel` 为只读复用 | 预计（UI 落点待统一评审确认） |
| 测试与独立样例 | `test/test_editor_section.py`、`editor-web/src/lib/section.test.ts`、`editor-web/src/scene/section-pick.test.ts`、`examples/course_section/`（均拟新增） | 内核/接口测试、竞态单测、裁剪拾取单测、圆管 + 方块独立复现样例 | 新增 | 支撑各节点 PR 独立验收与回归 | 无旧文件影响 | 已确定 |

- **涉及的公共接口或数据结构**：
  - **后端接口（拟新增）**：`POST /api/section/contours`
    - **请求体**：`{ node_id: string, origin_mm: [number, number, number], normal: [number, number, number], samples_per_edge?: number, max_chord_error_mm?: number, preview_revision?: string, binding_id?: string }`（`origin_mm`/`normal` 为目标零件局部 CAD 毫米坐标；`samples_per_edge` 默认 `64`，可选 `max_chord_error_mm` 触发曲边自适应加密；`preview_revision`/`binding_id` 为可选模型版本校验字段，具体字段名与含义将在四人统一评审中与 `zxr`/`zjc` 锁定为同一套版本协议，不另造冲突字段）。
    - **成功响应体**：`{ ok: true, node_id: string, preview_revision?: string, plane: { origin, normal, x_direction, y_direction }, edge_count: number, closed_contour_count: number, open_contour_count: number, material_area: number | null, area_valid: boolean, contours: [{ index, closed, role?: 'material' | 'hole', area: number | null, samples_3d }] }`。其中开放轮廓的 `area` 恒为 `null`；仅当 `open_contour_count === 0 && closed_contour_count > 0` 时 `area_valid = true` 且 `material_area` 为有效闭合截面净面积（否则 `area_valid = false`、`material_area = null`，避免开放轮廓误报面积）。
    - **失败响应体**：`{ ok: false, error_code: 'not_ready' | 'stale_model' | 'invalid_plane' | 'node_not_found' | 'superseded' | 'kernel_error', message: string }`（含版本失效 `stale_model` 与队列覆盖 `superseded`，与 `zjc` 错误语义对齐）。
  - **前端只读状态与外部复位契约（拟新增，供 `zxr`/`zjc`/`llk` 消费）**：
    - `SceneView.getSectionClip(): { nodeId: string; localOriginMm: Vec3; localNormal: Vec3; planeWorld: THREE.Plane; epsilonWorld: number; revision: number; contourStatus: 'idle' | 'pending' | 'ready' | 'empty' | 'error'; areaValid: boolean; materialAreaMm2: number | null } | null`（以 `localOriginMm`/`localNormal` 为唯一状态源，`planeWorld` 始终由当前 `M_display(nodeId)` 同步派生；`contourStatus` 明确暴露计算就绪状态供 `llk` 截图等待判断）。
    - `SceneView.onSectionClipChanged(cb): () => void`（剖切参数变更、`M_display(nodeId)` 变化触发 `planeWorld` 更新、`contourStatus` 状态切换以及清空剖切均触发通知）。
    - `SceneView.syncSectionTransform(nodeId?: string): void`（供拆解步进/复位更新节点显示矩阵后同步刷新 GPU 裁剪面、拾取过滤平面与 3D 辅助框，无需重算内核轮廓）。
    - `SceneView.clearSectionClip(): void`（全文档统一命名：同步作废在途请求、清空轮廓与辅助框、归还材质并仅移除剖切侧退批标记）。
- **跨模块调用调整**：首版基于现有基线 `nodeId` 独立交付；待四人统一评审锁定 `occurrenceKey` / `bindingId` / 统一模型版本字段及 `getInspectionPose` 接口后，在联调节点按同一协议适配对接，不另造冲突标准。
- **大规模重构**：无。所有新增逻辑按职责拆分为独立模块，避免堆入 `brep-renderer.ts`、`scene-view.ts` 或 `App.tsx`。

---

## 5. 跨模块影响分析

| 相关模块 / 作者 | 依赖或影响的行为 | 是否要改对方代码或破坏现有接口 | 潜在冲突 | 所需前置支持 / 待评审问题 |
| --- | --- | --- | --- | --- |
| 分步装配拆解 / `zxr`（已阅 [zxr.md](zxr.md)） | 1. 剖切目标与拆解移动项按原因**各自维护独立退批集合**并在 `rebuildInstances` 取并集，避免退出剖切时误恢复拆解零件合批（含第 0 步静止剖切）；<br>2. 以目标零件局部平面 `(localOriginMm, localNormal)` 为唯一状态源，拆解步进/复位更新 `M_display(nodeId)` 时通过 `syncSectionTransform` 同步刷新 GPU 裁剪面、拾取过滤平面与 3D 辅助框；<br>3. 共用保留半空间 `dot(n_w, r - o_w) >= -epsilonWorld`，轮廓层锚定 `{ nodeId }` 自动跟随 | 不改 `zxr` 独立拆解模块；在共享的 `brep-renderer.ts` 中将退批条件抽为按来源分组的集合，保持兼容 | `brep-renderer.ts` 的 `rebuildInstances` 与 `scene-view.ts` 的 `pick` 存在同一写入点；版本字段需与 `zxr` 的 `modelRevision`/`bindingId` 及 `zjc` 统一 | 统一评审确认 `E-03` 与 `S-02` 在 `brep-renderer.ts` 的先后顺序及显示矩阵变更通知入口；确认 `E-02c` 合入前 `S-01` 先基于 `_last_preview` 独立验收并对齐最终版本字段名 |
| 三维测量 / `zjc`（已阅 [zjc.md](zjc.md)） | 1. 剖切后隐藏边不可点选，可见孔口圆边（如 `u_link` 上件 `x=0` 保留 `x>0` 后的右侧 Ø2.7 mm 盲孔）可准确命中；<br>2. 通过 `getSectionClip()` 与 `onSectionClipChanged` 向测量暴露当前 `nodeId`、实时同步后的 `planeWorld`、`localOriginMm`/`localNormal` 及变化订阅（含拆解同步更新） | 不改测量内部逻辑；提供只读查询与变化通知接口，无剖切时返回 `null` 完全兼容 | 共同改动 `scene-view.ts` 的 `pick`（以及 `App.tsx` 工具切换）；后端版本失效字段需统一 | 统一评审确认 `M-03` 与 `S-04` 对 `SceneView.pick` 的改造顺序、共享裁剪过滤函数签名，以及 `M-05` 中 A–B 剖切样例的单零件归属与裁切侧锚点展示策略 |
| 三维批注、检查记录与 PNG 导出 / `llk`（已阅 [llk.md](llk.md)） | 1. **回应 `llk` 待协调项**：采用单零件 `ClippingGroup` 局部裁剪，**批注层位于 `OVERLAY_LAYER`（`ClippingGroup` 外），绝不会被裁掉**；<br>2. 裁剪与内核轮廓均画在 WebGPU 画布内，**PNG 导出自动保留当前剖切效果与轮廓**，且提供隐藏辅助框开关避免大箭头入图；<br>3. 在 `getSectionClip()` 中明确提供 `contourStatus`（`'idle' \| 'pending' \| 'ready' \| 'empty' \| 'error'`），并提供统一的 `clearSectionClip()` 供 JSON 导入事务复位剖切 | 不改批注逻辑；仅向 `llk` 暴露只读剖切就绪状态与统一复位方法 | 共享 `App.tsx` 浮窗/工具区与 `clearSectionClip()` 触发时机 | 统一评审确认：导出 PNG 时若 `contourStatus === 'pending'`，是否按 `zxr` 3.7 节约定等待当次轮廓变为 `'ready'/'empty'` 后再抓帧；确认 JSON 导入调用 `clearSectionClip()` 的入口 |
| 默认编辑器公共 UI / 全员 | 工具按钮入口与浮动面板排布 | 不破坏现有选区条、[FloatingPanels](../../editor-web/src/components/FloatingPanels.tsx) 与代码编辑区 | 四人同时在 `App.tsx` 顶部或浮窗区加按钮/面板可能造成布局拥挤或合并冲突 | 统一评审约定四个检查工具的统一入口区位（例如统一收纳在顶部检查工具条或浮动卡片槽位），并在 S-05 落地前核对 |

---

## 6. 开发任务拆分

每行对应一个可独立审查、独立合入 `master` 的 PR。首节点使用功能分支 `feature/section-view`，后续节点按 `feature/section-view-s02` ~ `s05` 拆分。

| 任务编号 | 任务名称 | 任务目标 | 开发内容 | 涉及代码范围 | 前置依赖 | 冲突或风险 | 预期成果 | 验收标准 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `S-01` | 后端单零件内核截面接口 | 按节点与局部平面算出目标零件精确截面轮廓 | 新增 `editor/section.py` 与 `live.preview_section_contours`，校验参数与可选模型版本、支持曲边弦高采样控制、返回 `material_area`/`area_valid`（开放轮廓 `area=null`）；在 `kernel.py`、`server.py` 增加 `POST /api/section/contours` 与单槽最新覆盖排队保护；编写圆管 + 方块与 `u_link` 单元测试（人工 1 天 / 辅助 1–2 小时） | 新增 `src/simplecadapi/editor/section.py`、`test/test_editor_section.py`；修改 `live.py`、`kernel.py`、`server.py`；只读复用 `queries.py` | 无 | 仅新增路由，与队友无代码写入冲突；需注意 marimo 内核串行排队与统一版本字段对齐 | 可独立调用的后端截面接口与可重跑 `pytest` 用例 | 圆管（OD Ø40 / ID Ø24 / H 60 mm）+ 方块场景垂直切圆管仅返回圆管内外 2 条闭合轮廓（采样点解析半径误差 ≤ 0.01 mm、折线弦高满足设定上界、`area_valid=true`），不含方块；`u_link` 共面切出开放轮廓时 `area_valid=false` 且开放轮廓 `area=null`；移出实体返回空列表且 HTTP 200；非法法向/节点/过期版本返回明确 4xx/错误码；`pytest` 全部通过 |
| `S-02` | 视口单零件局部实时裁剪 | 仅裁选中的单个零件，其余零件完整，内壁清晰，拆解态坐标同步 | 新增 `section-clip.ts`（以局部平面为唯一状态源并派生世界平面）；在 `brep-renderer.ts` 按来源独立维护剖切退批集合、克隆面/宽边材质并挂入 `ClippingGroup`（`DoubleSide` + TSL `frontFacing` 内壁区分色）；在 `scene-view.ts` 暴露 `setSectionClip`/`syncSectionTransform`/`clearSectionClip`/`getSectionClip`/`onSectionClipChanged` 及换模自动清理（人工 1–2 天 / 辅助 2–3 小时） | 新增 `editor-web/src/scene/section-clip.ts`；修改 `brep-renderer.ts`、`scene-view.ts`（兜底时含 `fat-lines.ts`） | 无（可与 `S-01` 并行） | 与 `zxr` 的 `E-03` 共改 `brep-renderer.ts` 的 `rebuildInstances`；WebGPU / WebGL2 双后端 `ClippingGroup` 表现需实机核验 | 单零件局部实时裁剪能力、矩阵同步钩子与状态订阅接口 | 选中圆管拖动平面时，仅圆管面/宽边/AO 同步裁剪、内壁无穿帮，同场景方块保持完整；改变目标节点显示矩阵调用 `syncSectionTransform` 后 GPU 裁剪面与 `planeWorld` 同步移动；退出剖切不破坏其他原因的退批集合，换模后材质与合批完整复原；`npm run typecheck / test / build` 全绿 |
| `S-03` | 截面轮廓覆盖层与拖动竞态控制 | 松手渲染精确内核轮廓，参数变化即作废旧请求，移出清空 | 在 `api.ts` 封装 `fetchSectionContours`；新增 `lib/section.ts` 管理参数变更即递增的 `requestSeq`、`AbortController`、模型版本校验、`contourStatus` 状态流转与短防抖；新增 `section-contour-layer.ts` 基于 `SceneLayerHost` 锚定 `{ nodeId }` 绘制全部 `closed`/`open` 轮廓折线（人工 1–2 天 / 辅助 1–2 小时） | 新增 `editor-web/src/lib/section.ts`、`section.test.ts`、`editor-web/src/scene/section-contour-layer.ts`；修改 `api.ts`；只读复用 `layer-host.ts`、`cad-three.ts` | `S-01`、`S-02` | 慢旧请求在新一轮拖动中途或换模后返回导致闪回；需确认轮廓线宽与深度偏移不与裁切面发生闪烁（z-fighting） | 轮廓渲染图层、完整竞态/版本失效单测及 `snapshotPng` 带轮廓实测图 | 松手后圆管切口精准显示内外两条闭合轮廓；单测覆盖：① 慢旧请求晚于快新请求返回、② 上一轮松手的慢请求在新一轮拖动（`done=false`）中途返回、③ 模型版本变化后旧请求返回，均被丢弃不闪回；拖出实体后轮廓消失且 `contourStatus='empty'`；`snapshotPng()` 保留裁剪与轮廓 |
| `S-04` | 剖切态拾取过滤 | 屏蔽裁除侧隐藏边/面/点，保证可见孔口可准确点选 | 新增 `section-pick.ts` 实现半空间点过滤与边线段先裁后测距；接入 `SceneView.pick`（仅对被剖切 `nodeId` 生效，使用同步派生后的 `planeWorld`，近处已裁掉外壳不参与遮挡，并修复第 237 行边候选二次查找问题）；补充纯逻辑与拾取回归测试（人工 1–2 天 / 辅助 1–2 小时） | 新增 `editor-web/src/scene/section-pick.ts`、`section-pick.test.ts`；修改 `editor-web/src/scene/scene-view.ts` | `S-02` | **强互斥**：与 `zjc`（`M-03`）、`zxr`（`E-04`）共同触及 `SceneView.pick`，须按统一评审排定的次序认领 | 剖切拾取过滤逻辑与单测/实机证据 | 剖切开启时点击裁除侧边/面返回 `null`；跨面边线段截断测试（含 `x=0` 边界、镜像翻转及节点矩阵偏移后同步过滤）全过；`u_link` 上件 `x=0` 保留 `x>0` 后左侧盲孔不可选、右侧 Ø2.7 mm 孔口可选；未开剖切时原有拾取无回归 |
| `S-05` | 交互面板、3D 拖拽句柄与独立样例验收 | 在默认代码模式落地顺滑的交互体验并完成圆管样例与帧率量化验收 | 新增 `SectionPanel.tsx`（目标零件、默认居中/一键居中、X/Y/Z、翻转、包围盒滑块与 `Shift` 精细/滚轮步进、平滑正视剖面、隐藏辅助框、内外环与 `area_valid` 面积摘要、快捷键 `F`/`X`/`Y`/`Z`/`Esc`、复位）与 `SectionHandle.tsx`（复用 `PressPullHandle` 单轴箭头、`WorkplanePatches` 辅助框与 `SceneLabel` 随动坐标标签，跟随局部平面同步位置）；接入 `App.tsx` 与 `zh-CN.json`；提交圆管 + 方块样例及完整验收截图与帧时记录（人工 2 天 / 辅助 2–3 小时） | 新增 `SectionPanel.tsx`、`SectionHandle.tsx`、`examples/course_section/tube_and_block.py`；修改 `App.tsx`、`editor-web/src/i18n/locales/zh-CN.json`；只读复用 `camera-rig.ts`、`SceneLabel.tsx` | `S-02`、`S-03`（建议 `S-04` 合入后一并验） | 与队友共改 `App.tsx` 与 `zh-CN.json`；需通过 `src/i18n/i18n.test.ts` 中文字段全覆盖检查 | 完整交互剖切功能、独立样例脚本、拖动帧时数据与验收材料 | 在源码版默认编辑器实机走完独立样例全部 4 条通过条件并核对一键居中、Shift 精细微调、平滑正视剖面、隐藏辅助框与截面摘要；记录拖动期间 `requestAnimationFrame` 帧时与 Network 0 请求证据；`npm run typecheck / test / build` 与 `i18n` 测试全绿；为 `u_link` 五步联合验收就绪 |

---

## 7. 测试与验收方案

### 7.1 计划执行的功能与联调验收矩阵

> 以下新功能与浏览器交互验收均为**计划执行**，与 7.2 节已完成跑通的基线探针实测严格分开。

| 验证目的 | 样例与复现步骤 | 当前结果与优化后的通过条件 | 测试及证据 |
| --- | --- | --- | --- |
| 功能正确、达到目标（独立样例 4 条通过条件） | 打开独立样例 `tube_and_block.py`（圆管 OD Ø40 / ID Ø24 / H 60 mm 置于 `(10, 5, 0)` mm，方块 20×20×20 mm 置于 `(60, 0, 0)` mm）。选中圆管，设法向 `+Z`：<br>1. 拖动滑块或 3D 箭头至 `z = 30 mm` 松手；<br>2. 将平面拖至 `z = 75 mm`（移出实体）松手；<br>3. 连续快速来回拖动并在 `z = 15 mm` 松手；<br>4. 全程观察一旁的方块 | 当前：无剖切能力。<br>优化后：<br>1. `z = 30 mm` 处出现内外两条闭合圆形轮廓（采样点解析半径 20.00 / 12.00 mm、误差 ≤ 0.01 mm，折线弦高满足下文口径，`area_valid=true`）；<br>2. 移至 `z = 75 mm` 后轮廓消失；<br>3. 连续快拖最终只显示 `z = 15 mm` 的轮廓，无旧轮廓闪回；<br>4. 另一零件（方块）全程完整不被裁剪 | 计划执行：`test/test_editor_section.py`、`editor-web/src/lib/section.test.ts`、源码版默认编辑器操作记录（含圆管尺寸、平面方向、步骤）与剖切截图 |
| 异常或边界 | 1. 旋转 90° 的圆管与斜切 45°、端面共面 `z=0`/`z=60`、切线擦边；<br>2. 零法向、非法 `node_id` 或过期模型版本请求；<br>3. 竞态三场景：慢旧请求晚于快新请求、上一轮松手的慢请求在新一轮拖动（`done=false`）中途返回、模型版本变化后旧请求返回；<br>4. 剖切开启时执行拆解步进/复位，或切换笔记本/重跑模型 | 1. 旋转后采样点世界/局部误差 ≤ 0.01 mm；擦边/共面不崩溃且开放/闭合轮廓均正确绘制，含开放轮廓时 `area_valid=false` 且界面不显示误导面积；<br>2. 后端返回明确 `4xx`/错误码，前端提示且无残影；<br>3. 三类过期响应均被丢弃、拖动中途不闪现旧轮廓；<br>4. 拆解步进时 GPU 裁剪面、拾取过滤平面与辅助框同步跟随，退出剖切不破坏拆解退批；切模型自动复位并取消在途请求 | 计划执行：后端 `pytest` 边界用例、前端 `vitest` 竞态/版本失效/矩阵同步单测、人工复现截图 |
| 已有功能回归、跨模块联验 | 1. 未开剖切时复跑原有选区、参数滑块、草图点选、`npm test`（含 `i18n.test.ts`）与 `test_inspect_brep_queries.py`；<br>2. 在 [u_link_motor_mount.py](../../examples/u_link_motor_mount/u_link_motor_mount.py) 执行五步联合流程：移开外壳 → 选中上件按 `x = 0` 保留 `x > 0` 剖切 → 尝试点左侧裁除盲孔与右侧可见 Ø2.7 mm 盲孔 → 孔口旁加批注并导出 PNG → 复位重开导入 JSON | 1. 原有前后端测试 100% 回归通过；<br>2. 轮廓与上件精准对齐；左侧已裁掉的边点不到，右侧可见孔口可被 `zjc` 测出 Ø2.7 mm；`llk` 导出的 PNG 保留当前剖切与轮廓且批注不被裁；导入 JSON 后通过 `clearSectionClip()` 干净复位 | 计划执行：前后端自动化测试日志、`section-pick.test.ts`、`u_link` 联合验收步骤记录与截图（与 `zxr`、`zjc`、`llk` 共同复核） |

- **截面精度三层口径（避免混用）**：
  1. **内核求交精度**：OpenCASCADE `BRepAlgoAPI_Section` 几何容差为 `1e-7 mm`；
  2. **采样点解析精度（核心断言口径）**：`samples_3d` 每个节点到理论解析截面曲线与平面的距离误差 **≤ 0.01 mm**，`length_exact` 误差 ≤ 0.01 mm；
  3. **折线离散弦高误差（sagitta）**：固定 `samples_per_edge = 32` 在 Ø40 mm 整圆上的弦中点偏差约为 `20 × (1 - cos(π / 31)) ≈ 0.103 mm`（视觉已平滑，但不等于整条显示折线全段 ≤ 0.01 mm）。为此，`S-01` 默认提高曲边采样密度（默认 `samples_per_edge = 64` 时弦高约 `0.025 mm`，并支持按 `max_chord_error_mm` 对曲边自适应加密——例如 Ø40 mm 整圆加密至约 101 点即可把整段弦高也压到 ≤ 0.01 mm，直边仍保持 2 点不增加冗余顶点），在 `test_editor_section.py` 中分别断言“采样点解析精度”与“折线弦高上界”。
- **性能量化指标与视觉人工判据**：
  - **拖动流畅度（可量化）**：在源码版默认编辑器拖动 `tube_and_block` 与 `u_link` 剖切平面 2–3 秒，通过 `requestAnimationFrame` 记录连续帧间隔，目标平均帧率 ≥ 55 FPS（60 Hz 显示器下 p95 帧时 ≤ 20 ms），且拖动期间浏览器 Network 面板后端截面请求数为 **0**；
  - **视觉对齐与内壁辨识（人工替代判据）**：截取正视与斜视对照图，由复核人核对：① 轮廓线与圆管内外壁边界肉眼重合、无错位漂移；② 内壁背面色与外壁可区分且另一方块全程无裁口。

### 7.2 已执行的基线探针实测（供复核参考）

在 Windows x64、CPython `3.10.22`、`simplecadapi 2.3.0.post1`（源码叠加同版本预编译 `_native.cp310-win_amd64.pyd`）、Node `v24.13.0`、Three.js `0.186.1` 下，基于基线 `389d430667679d5fda3188956b023542aa4237f2` 已实测：

1. **基线自动化测试**：前端 `npm run typecheck` 通过、`npm test` 29 个文件 331 项测试全过、`npm run build` 通过；后端 `pytest test/test_inspect_brep_queries.py` 25 项全过。
2. **圆管 + 方块（含旋转平移）内核截面实测**：
   - 圆管（OD Ø40 / ID Ø24 / H 60 mm，放置于 `(10, 5, 0)` mm）在局部 `z = 30 mm`、`normal = [0, 0, 1]`、`samples_per_edge = 32` 下耗时 **`20.61 ms`**，返回 `edges=2, closed=2, open=0`，外环 `role=material`（全点 `r = 20.000000 mm`）、内环 `role=hole`（全点 `r = 12.000000 mm`）；移出实体 `z = 75 mm` 耗时 **`0.48 ms`**，返回 `0` 轮廓。
   - 将圆管绕 Y 轴旋转 90° 并平移至 `(100, 20, 10)` mm，以世界平面 `o=[130, 20, 10], n=[1, 0, 0]` 反变换求交再投回世界坐标，实测平面误差 **`0.00000000 mm`**，内外圆半径仍为 `20.000000 / 12.000000 mm`。
   - 边界实测：斜切 45°（`4.71 ms`，2 闭合椭圆）、纵切 `x=0`（`8.42 ms`，2 闭合矩形，面积 `960.000 mm²`）、外壁擦边 `x=20`（`2.22 ms`，1 开放边不报错）、刚移出 `x=20.01`（`0.44 ms`，0 轮廓）。
3. **联合装配 `u_link_motor_mount.py` 上件（`node/u-link-motor-mount-assembly/body`）内核实测**：
   - `x = 0, n = [1, 0, 0]`（`zjc` 联验平面，`samples_per_edge = 32`）：耗时 **`9.6 ~ 15.2 ms`**，`edges=2, closed=1, open=0, area=137.427 mm²`；
   - `z = 0, n = [0, 0, 1]`：耗时 **`47.7 ms`**，`edges=52, closed=1, open=4`；
   - `y = 2.5, n = [0, 1, 0]`：耗时 **`39.3 ms`**，`edges=26, closed=2, open=13`；
   - `x = 200`（移出实体）：耗时 **`15.45 ms`**，`0` 轮廓。
   - 参数结论：`samples_per_edge = 32` 与 `16` 耗时几乎持平（差值 < 4 ms）但圆弧明显更平滑；共面/复杂交接面必现 `open` 轮廓，故渲染层须全量绘制 `contours`。

### 7.3 独立样例复现脚本（基线现状对照）

在空目录内依次保存以下三份标准笔记本（`tube.py`、`block.py`、`tube_and_block.py`），使用 `sca edit tube_and_block.py` 打开即可复现独立样例的初始双零件场景（圆管位于 `(10, 5, 0)` mm、参考方块位于 `(60, 0, 0)` mm；基线无剖切，实现 `S-05` 后用于四条通过条件验收）：

**`tube.py`**（外径 Ø40 mm、内径 Ø24 mm、高 60 mm 圆管）：

```python
# /// script
# requires-python = ">=3.10"
# dependencies = ["simplecadapi==2.3.0.post1"]
#
# [tool.simplecadapi]
# kind = "part"
# id = "tube"
# revision = "1.0.0"
# ///
import marimo

app = marimo.App()

with app.setup:
    import simplecadapi as scad


@app.cell
def _():
    _outer = scad.make_cylinder_rsolid(radius=20.0, height=60.0)
    _inner = scad.make_cylinder_rsolid(radius=12.0, height=60.0)
    tube = scad.cut_rsolid_list(_outer, _inner)[0]
    return (tube,)


if __name__ == "__main__":
    app.run()
```

**`block.py`**（20 × 20 × 20 mm 另一零件）：

```python
# /// script
# requires-python = ">=3.10"
# dependencies = ["simplecadapi==2.3.0.post1"]
#
# [tool.simplecadapi]
# kind = "part"
# id = "block"
# revision = "1.0.0"
# ///
import marimo

app = marimo.App()

with app.setup:
    import simplecadapi as scad


@app.cell
def _():
    block = scad.make_box_rsolid(20.0, 20.0, 20.0)
    return (block,)


if __name__ == "__main__":
    app.run()
```

**`tube_and_block.py`**（双零件装配）：

```python
# /// script
# requires-python = ">=3.10"
# dependencies = ["simplecadapi==2.3.0.post1"]
#
# [tool.simplecadapi]
# kind = "assembly"
# id = "tube_and_block"
# revision = "1.0.0"
# ///
import marimo

app = marimo.App()

with app.setup:
    import simplecadapi as scad


@app.cell
def _():
    tube = scad.use("tube.py")
    block = scad.use("block.py")
    return block, tube


@app.cell
def _(block, tube):
    _asm = scad.make_assembly_rassembly(assembly_id=scad.notebook_id(), name="Tube and block")
    _asm = scad.add_component_rassembly(
        _asm, tube, "tube_inst", scad.make_placement_rplacement((10.0, 5.0, 0.0))
    )
    tube_and_block = scad.add_component_rassembly(
        _asm, block, "block_inst", scad.make_placement_rplacement((60.0, 0.0, 0.0))
    )
    return (tube_and_block,)


if __name__ == "__main__":
    app.run()
```

---

## 提交前自查

- [x] 七节均已填写，目标、独立样例与[课程项目工作清单](../course-project-tasks.zh-CN.md)一致，其他组员能按 7.3 节脚本复现现状。
- [x] 设计稿中的提交哈希 `389d430667679d5fda3188956b023542aa4237f2` 与团队基线一致；仓库内的源码和文档链接均使用相对路径，并已从 `docs/designs/qfy.md` 逐条核对可达。
- [x] 关键判断（零件局部坐标、Three.js WebGPU `ClippingGroup` 机制、共面开放轮廓、射线拾取缺口）均可追溯到源码或本地实测；拟新增内容、待实机验证项与已观察结果已明确区分。
- [x] 修改范围表区分只读复用、新增与修改，列出公共接口、调用方、重构边界及待实机确认项的验证办法。
- [x] 跨模块分析写明对 `zxr`、`zjc`、`llk` 的接口契约、互斥写入点与待统一评审协调的问题。
- [x] `S-01`~`S-05` 每个节点对应一次独立 PR，具备具体交付物、复跑命令/验证步骤和量化通过条件。
- [x] 验收覆盖优化前后差异、异常边界、已有功能回归与跨模块联验，注明要补的测试，并给出无法量化效果的替代判据。
