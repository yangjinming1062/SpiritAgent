# 仓库构建与验证

命令默认从仓库根执行。提交前运行 [.pre-commit-config.yaml](../.pre-commit-config.yaml) 定义的完整门禁，检查自动修正产生的差异并复验。

```sh
uv tool run --python 3.13 pre-commit run -a
```

## 按改动选择验证

| 改动 | 专项入口 |
|---|---|
| 文档 | 核对源码事实、相对路径、标题锚点和图表渲染，运行 `git diff --check` 检查空白 |
| Python 分层 | 本页的 [导入](#导入检查)与 [Backend 架构](#backend-架构检查)检查 |
| Client | `pnpm --dir client lint`、`pnpm --dir client typecheck`。改 preload 或构建入口时另跑 `pnpm --dir client build` 并查看产物 |
| Remote | `pnpm --dir remote lint`、`pnpm --dir remote typecheck`、`pnpm --dir remote build`。扫码、麦克风与后台恢复在 iOS Safari 和 Android Chrome 实测 |
| 共享协议／预设 | `uv run --project backend --locked python scripts/generate_protocol.py --check`，再跑 Client／Remote 的 lint、typecheck 和 build。去掉 `--check` 可更新生成物 |
| 原生宿主 | 在目标平台执行 `pnpm --dir client build:native`，再按本页对应实机清单验收 |
| Installer／Runner wheel | [构建安装器](#构建安装器)，用目标平台验证实际载荷、首装和修复 |
| 音频或模型 | 实际试听，或核对真实请求、返回和消费结果。区分静态检查、构建和实机证据 |

## 持续生活验收

完成引导，配置所需模型和能力，记录提交、平台、时区和供应商。用自然交流在多个本地日观察「缘由 → 行动或等待 → 结果 → 后续影响」，首轮可观察七天。先从桌面或手机可见体验判断，再经[生活接口](../backend/entrypoints/http/routes/companion_life.py)核对事项、任务与成果。

| 场景 | 证据 |
|---|---|
| 独处、回应与延续 | 使用不同人设、记忆和作息回放同一互动。观察自主开始、跨日接续、沉默、未接听和回应，并核对话题能接回实际会话 |
| 经历、来源与分享 | 对照计划、虚拟情境、真实操作和成果。私下经历只按实际授权渠道公开，阅读和创作能影响后续选择、聊天或日记，已分享的经历继续读取当时的影像附件 |
| 暂停与恢复 | 用隔离环境覆盖用户暂停、重启、执行位占用、供应商未知结果和迟到结果。按原请求恢复，核对费用与最终成果 |
| 安静与多端 | 覆盖临时安静、全屏、离线、账户切换、跨设备事件重放及留言去重 |
| 作息与呈现 | 用可控时钟覆盖入睡、被打断、回睡或自然醒、错过过渡与夏令时，两个原生宿主分别核对实际画面 |

自然观察和故障注入分别留证，记录人工介入、配置变化、失败与未覆盖项。证据须脱敏。

## macOS 桌面验收

在实际图形会话分别检查开发包和打包产物，记录系统、Electron、架构、屏幕与授权。

- 验证 arm64 与 x64、缺文件或错误架构时的窗口回退，以及正式包签名和公证。
- 检查 Finder 原生图标及拖放、透明命中、头像菜单与前台焦点。覆盖混合 Retina、系统 Dock 和菜单栏、Spaces、全屏、锁屏、拔屏及休眠。
- 覆盖辅助功能授权、撤销与降级，核对应用目录及本屏激活、跨屏迁移和关闭保存提示。
- 验证窗口与桌面双向交接、录音或上传阻断、换号、取消与崩溃恢复，保留来源草稿和阅读位置。

## 常驻影像验收

用多套造型、两个环境、静图及多段合格循环覆盖备片顺序、任务去重、能力缺失、重启与未知供应商结果。分别在 Windows 和 macOS 观察可见桌面上的实际首帧、循环边界、换装、锁屏、安睡与起身，以及解码失败的同场景回退。

在桌面按原速连续播放至少十轮待机视频，观察人物有可辨的自然微动，姿态、视线、支撑与持物关系稳定，每轮的节奏及首尾衔接自然。分别检验阅读等持续活动的必要动作、纯环境的局部动态，以及跳舞或起身喝水等单次动作的完整过程。重做视频时核对冻结首帧、成品切换时的回执和被替换文件的回收。

从照片和已分析的环境图发起视频升级，检查身份、穿戴、运动和循环接点。核对作品入口和默认壁纸随升级切换。另验升级排队时重新分析、成片损坏时显示其封面、原图作为制作素材续用，以及分享过的附件仍可回看。

在桌面模式将有同环境循环的图片设为默认壁纸，核对待机、重连与模式交接都显示所选作品。分别覆盖生活活动结束、匹配素材缺失、正在播放的视频解码失败后回到视频壁纸，以及起身配对。连续点播两段循环视频并更换默认壁纸，核对两段各完整播放一遍再切回最新选择。显式展示图片时核对首帧确认和停留时间。以可见首帧核对桌面和手机的“当前呈现”及手机作品库操作，并检查确认换装、换装失败和纯环境壁纸的默认标记。

## Windows 桌面验收

记录 Windows、Electron、host／DLL 架构、屏幕和 DPI。图层、输入或恢复失败时使用窗口模式，保留恢复记录。

| 范围 | 实机核对 |
|---|---|
| 桌面、输入与工作区 | 现代图标层及传统 WorkerW、原生图标整理、输入法、拖放、透明命中、头像首击、系统全屏与工作区预留。覆盖混合 DPI、负坐标、竖屏和拔屏，其他屏幕继续可用 |
| 托盘与透明样式 | 在不同主题、缩放、图标数量和窄屏下对照原生画面，真实点击系统按钮、溢出菜单和 Win+B。改透明样式时检查正式入口冷启动、自动恢复、同一 Explorer 连续进出 30 次、升级及任务栏重建。记录组件 hash、阶段耗时和系统恢复结果 |
| 交接与恢复 | 覆盖录音或上传阻断、进入中取消、换号、退出、休眠和热键冲突，分别停止主进程、renderer、host 或 guardian。核对 AppBar、样式、任务栏、系统壁纸和下次启动处理待恢复记录 |
| Dock 目录与窗口 | 验证固定项、打包应用、重新扫描、跨屏定位、模态、保存提示、前台竞争、Jump List 和 DWM 预览。核对失效窗口或旧菜单不会误启动，预览、右键、拖放和滚动正常释放 |
| 打包与媒体 | 检查各架构应用、helper 和 DLL manifest 对应、无外部 VC／UCRT 依赖。验证草稿与阅读位置接续、未读与未听、开播与失败回退 |

## 导入检查

```sh
uv run --no-project --python 3.13 python scripts/check_imports.py --strict-imports
uv run --no-project --python 3.13 python scripts/check_runner_architecture.py
```

[导入检查](check_imports.py)使用 `--strict-imports` 作为门禁。`--fix` 会改文件。[Runner 分层检查](check_runner_architecture.py)静态验证依赖和资源所有权。

## Backend 架构检查

```sh
uv run --no-project --python 3.13 python scripts/check_services_architecture.py
```

[检查器](check_services_architecture.py)核对 Backend 依赖方向、跨业务访问和入口 SQL。

## 媒体质量样本

在有数据库配置的 Backend 环境运行 `uv run --project backend --locked python scripts/media_quality_samples.py --user-id ID`。[脚本](media_quality_samples.py)只读查询候选、参考、模型与选择依据，`--job-id ID` 可定位指定任务。

## 提示词调试

```sh
uv run --project backend --locked python scripts/check_llm_contracts.py
uv run --project backend --locked python scripts/debug_prompt.py
```

[模型契约检查](check_llm_contracts.py)静态核对声明的输出约束。[调试器](debug_prompt.py)默认用模拟资料，配置数据库后可用 `--db --user-id 1 --preset companion` 读取实际资料。真实供应商请求与下游结果单独留证。

## Client 开发与打包脚本

[Client package.json](../client/package.json)定义构建与打包入口。直接调用 builder 前须构建。在 macOS 可用 `pnpm --dir client exec electron-builder --dir --mac --arm64` 打包 arm64，x64 替换架构参数。[after-pack.cjs](../client/scripts/after-pack.cjs)维护打包应用身份，[notarize.cjs](../client/scripts/notarize.cjs)接受 `APPLE_NOTARY_PROFILE` 或脚本定义的 Apple ID／API key 组合。正式签名和公证在 macOS 实机验证。

## 手机远程页面构建

`pnpm --dir remote build` 生成 Remote 和共享管理端产物。[Backend Dockerfile](../backend/Dockerfile)从仓库根上下文构建并托管。

## 构建安装器

在目标平台配好 uv、Node.js／pnpm、Rust／Cargo 及原生工具链。[build.py](build.py)同步版本、构建 Runner wheel 与 Client、暂存载荷并打包 Tauri 安装器。

```sh
uv run --no-project --python 3.13 python scripts/build.py --version 1.2.3
uv run --no-project --python 3.13 python scripts/check_runner_package.py --wheel runner/dist/spirit_agent-1.2.3-py3-none-any.whl
```

将版本和 wheel 路径替换为实际值。版本参数会写入清单。复用构建产物必须匹配版本、目标架构和 wheel，桌面产物须保留相邻 `.runner-sha256`。默认产出 `release/SpiritAgent-Setup-<version>.dmg` 或 `.exe`。签名参数作用于桌面产物。Installer 的签名和公证需单独验证。

## 发布

推送 `vX.Y.Z` tag 触发[发布工作流](../.github/workflows/release.yml)。双平台安装器上传后自动发布新建 GitHub Release，已有 Release 保留其发布状态。工作流产物未做平台证书签名与 macOS 公证。

Backend、Client、Remote 和 Runner 从同一提交构建并同步发布。部署前停止受理新任务并收敛在途工作，按 [Backend 配置与迁移](../backend/README.md#配置与迁移) 升级，核对数据和草稿后恢复写入。

## Release notes

```sh
uv run --project backend --locked python scripts/gen_release_notes.py v1.3.0 --from-tag v1.2.0
```

[脚本](gen_release_notes.py)在未指定起点时查找上一版本。需要 `LLM_API_KEY`、`LLM_BASE_URL`（含 `/v1`）和 `LLM_MODEL_NAME`，CI 使用同名 secrets。

## 共享图标资源

母图为 [client/assets/icon.png](../client/assets/icon.png)，保留 alpha，同步 ICO、ICNS 和 [Installer 图标](../installer/src-tauri/icons/)，检查最终打包产物。
