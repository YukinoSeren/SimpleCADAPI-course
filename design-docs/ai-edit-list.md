# Windows 几何编辑清单与隔离预览

2027-01-02 · list01

用户希望点选可见的模型特征，输入想得到的尺寸，把结果列入清单。在人工复核几何变化之前，工程应保持原状。原编辑器已有原生测量、剖切、选择和场景绑定。此次沿用这些接口，把建议、预览和写入分为三个明确动作。

| 约束 | 处理 | 回归检查 |
| --- | --- | --- |
| 建议来源不应限制清单使用 | 手填文字和通过核对的建议走同一清单接口。原话与建议分开保留。 | 清单纯值测试、浏览器刷新和归档 |
| 迟到的建议可能落到另一个孔 | 校验会话、请求、版本、命中和清单修订。澄清、取消和失效回复不入单。 | 取消后交付、换目标、旧修订测试 |
| 单项特征和批量扩孔的几何证据不同 | 同组扩孔走冲突图。孔深和板厚等单独冻结清单，提交前再次核对。 | 冲突测试、扩孔及孔深两条浏览器流程 |
| 用户确认必须对应当前看到的几何 | 核对 B 侧呈现凭据与报告，保存时重新隔离构建并在同一事务归档。 | 过期画面、文件变动、写入取消与恢复测试 |
| 示例依赖本机原生 SDK | 在全新工作目录构建 Windows AppContainer 运行环境，普通编辑器保持原入口。 | 源码与运行时清单比对、回环浏览器检查 |

## 分支提交

1. **Record the edit-list and preview boundaries** 记录范围及决定。
2. **Isolate CAD reconstruction and bind edits to reviewed versions** 将原生校验、清单、预览凭据和版本事务放到独立服务中。
3. **Route verified suggestions and manual requests to one edit list** 使用单一输入框，用户明确选择是否请求建议。
4. **Deploy the Windows editor into an independent sample workspace** 根据本机参数部署样件、网页和只读 SDK。
5. **Exercise list persistence, cancellation and geometry review** 随代码交付纯值、协议、故障注入和浏览器复验。
6. **Document the offline editor entry and reproducible checks** 提供使用和复验入口。
7. **Install the localized desktop extension only in sample workspaces** 将中文桌面工具与通用库分开交付。首次 CI 的英文检查发现桌面提示与中文指令解析进入了通用库。保留原有检查和中文体验，改由安装器在独立部署中装入桌面扩展。标准安装缺少扩展时明确拒绝样件模式。

## 范围

仅对独立工作区中受支持的样件启用。手动入单和立即预览可以离线使用。正式部署不带真实额度或模拟器。测试中的 Codex 协议回复是合成的。几何检查不证明紧固件、配合、受力和用途满足设计要求。仓库不保存运行中的工程、用户登录、历史库或浏览器状态。

[部署与复验步骤](../tools/ai-edit/README.md)
