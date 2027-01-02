# Windows 离线几何编辑器

这个入口将已构建的编辑器和随附样件复制到全新的工作目录。首次打开时以双孔安装板为例，之后可以重开已有副本。编辑器只监听本机回环地址。几何重建通过 Windows AppContainer 运行，隔离失败时停止处理。桌面包的模型调用授权为空，不携带助手模拟器、账户或调试端口。

中文桌面扩展的源码在 `tools/ai-edit/ai_edit`。部署脚本只把它安装到新建的独立编辑器目录及其隔离运行时。常规 SimpleCADAPI 安装不包含该扩展。

## 准备

使用 Windows x64、带 Tk 和 pythonw.exe 的完整 CPython 3.13、Node.js 22、系统安装的 Google Chrome 和本地可写的 NTFS 目录。示例命令在仓库根目录的 PowerShell 中执行。

1. 按仓库的开发流程构建前端。部署脚本从 `src/simplecadapi/editor/webui` 读取产物。每次修改前端后重新构建。

   ```powershell
   Push-Location editor-web
   npm ci
   npm run build
   Pop-Location
   ```

2. 准备两份可信、独立的 Python 包目录。使用与源码匹配的 x64 CPython 3.13 原生模块及其依赖。传入包的父目录，不要传入用户主目录、仓库、整个 Python 安装目录或通用环境。隔离运行时会复制依赖文件。

   * `--sdk` 指向 SimpleCADAPI 及其 `editor` 依赖的安装目录，必须含 `simplecadapi/_cpp/_native.cp313-win_amd64.pyd` 和 SimpleCADAPI 包元数据。开发机可使用本仓库构建的 wheel 安装到该目录。
   * `--env` 指向编辑器覆盖依赖目录，需要 `marimo` 和对应的单份 `marimo-*.dist-info`、`python_utils`、`stl` 和 `trimesh`。已验证基线使用 marimo 0.25.0、python-utils 3.9.1、numpy-stl 3.2.0、trimesh 4.11.3。其余依赖从 SDK 目录及本机 Python 安装加载。
   * 安装依赖和构建前端可能需要下载。离线环境可提前准备好依赖及前端产物。部署脚本本身不下载文件。

3. 将下方示例中的依赖路径换成本机实际位置。`--out` 必须是仓库和依赖目录以外、尚不存在的新目录。使用本机短路径，不使用符号链接、目录联接或网络盘。

   ```powershell
   py -3.13 -BSI -X utf8 tools/ai-edit/deploy.py --out C:\SCA\studio01 --sdk C:\SCA\sdk --env C:\SCA\editor-deps
   ```

## 使用和复核

双击新目录中的「打开 SimpleCAD.cmd」。点「AI 修改」，再点选一个盲孔的孔口圆边或孔壁。例如输入「孔深改成 8 毫米，直径不变，只改这个孔」，直接加入清单。刷新页面可以继续查看待办。点击预览，切换修改前后画面，核对实测尺寸与影响范围，再决定确认或放弃。确认后可在版本历史中核对新版本。

部署目录保留 `src-course/src` 与隔离 SDK 的相对布局。安装器生成 `desktop/paths.json`、`assistant-policy.json` 和 `identity.json`，启动时检查程序、样件、Python 和原生模块。遇到故障可查看部署目录中的 `session/sdk.log` 和 `session/startup.log`。部署目录内的副本、版本、浏览器状态、本机路径与日志均留在本机。升级、迁移机器或替换依赖时重新打包到新的空目录，保留旧目录以便继续访问原副本。

## 清单与版本

- 「按尺寸填写要求」把选定操作和尺寸填入文本框，可继续修改。点击「直接加入清单」后，待办可在刷新后继续查看。
- 组合预览适用于同组平底盲孔扩径，最多 8 项、4 个不同孔。孔深、板厚、移动、新孔等按单项复核，清单中需只保留这一项。能否实际修改取决于所选实体、源码绑定和几何检查结果。
- 预览时可切换 A、B 画面。确认 B 侧后才创建版本。历史记录可用于预览和恢复。切换目标、清单修订或模型版本时请重新核对。
- 默认安装不连接模型。测试环境使用 Codex 协议模拟器，验证有效建议直接入单以及澄清和取消后不入单。此构建没有真实登录或推理授权入口。

## 开发者复验

仓库的常规 Python 测试包含 `test/test_ai_edit_list.py`。Windows 隔离测试另用全新输出目录，保留运行记录，不要指向桌面安装或已有工作目录。先完成上文的网页构建和依赖准备。

```powershell
py -3.13 -BSI -X utf8 tools/ai-edit/qa/run.py --out C:\SCA\qa01 --sdk C:\SCA\sdk --env C:\SCA\editor-deps
```

上面的命令验证清单、草稿、版本事务、故障处理与提交凭据。若要复核实际操作，请准备可由 Node 加载的 Playwright（支持 `routeWebSocket`）、Chrome 和 WebGPU。把 `NODE_PATH` 设为含 Playwright 的 node_modules 目录，另选新目录执行下列命令。指定端口及其下一端口应空闲。

```powershell
py -3.13 -BSI -X utf8 tools/ai-edit/qa/run.py --out C:\SCA\qa02 --sdk C:\SCA\sdk --env C:\SCA\editor-deps --browser --port 21810
```

浏览器仅允许访问当前回环服务。前两组在模拟环境验证澄清、取消和左孔直径 6 → 8 mm。第三组关闭建议接口，验证直接填写左孔深度 7 → 8 mm。两个保存案例均检查刷新前后清单、A/B 切换、确认次数、版本和两孔实测尺寸。结果在测试目录的 `evidence` 下。测试安装包含模拟器和合成数据，不用于日常编辑。
