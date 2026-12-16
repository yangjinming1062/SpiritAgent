# 检查、构建与发布

命令从仓库根执行。备好 uv、Python 3.13、Node.js 24 和 pnpm 11.5.2，首次运行先安装依赖。

```sh
pnpm --dir client install --frozen-lockfile
pnpm --dir remote install --frozen-lockfile
```

提交前运行[完整门禁](../.pre-commit-config.yaml)，自动修正后检查差异并复验。

```sh
uv tool run --python 3.13 pre-commit run -a
```

## 专项检查

| 改动 | 验证 |
|---|---|
| 文档 | 核对源码、路径、锚点和图表渲染，运行 `git diff --check` |
| Client | `pnpm --dir client lint`、`pnpm --dir client typecheck`。改 preload 或构建入口再运行 `pnpm --dir client build` 并检查产物 |
| Remote | `pnpm --dir remote lint`、`pnpm --dir remote typecheck`、`pnpm --dir remote build`。在 iOS Safari 和 Android Chrome 实测扫码、麦克风和后台恢复 |
| 共享契约 | `uv run --project backend --locked python scripts/generate_protocol.py --check`，去掉 `--check` 更新生成物。两端均跑 lint、typecheck、build |
| 原生宿主 | 在目标平台运行 `pnpm --dir client build:native`，再做[桌面实机验收](#桌面实机验收) |
| 分发载荷 | [构建安装器](#构建安装器)，在目标平台核对载荷、首装与修复 |

分别检查 [Python 导入](check_imports.py)（`--fix` 会改文件）、[Runner 依赖与资源归属](check_runner_architecture.py)、[Backend 分层与入口 SQL](check_services_architecture.py)。

```sh
uv run --no-project --python 3.13 python scripts/check_imports.py --strict-imports
uv run --no-project --python 3.13 python scripts/check_runner_architecture.py
uv run --no-project --python 3.13 python scripts/check_services_architecture.py
```

### 提示词调试

```sh
uv run --project backend --locked python scripts/check_llm_contracts.py
uv run --project backend --locked python scripts/debug_prompt.py
```

前者静态检查输出约束。后者用模拟资料组装请求，加 `--db --user-id ID` 可读取指定账户资料。另验真实请求、返回与下游结果，音频须试听。

### 媒体质量样本

```sh
uv run --project backend --locked python scripts/media_quality_samples.py --user-id ID
```

只读查询保留检查点的聊天媒体任务，范围为近七天结束的任务和近七天更新的 `unknown` 任务。默认跳过首轮单候选通过项，加 `--job-id ID` 可核对范围内指定任务各槽位的候选、参考、模型与选择依据。

## 持续生活验收

完成引导和能力配置，记录提交、平台、时区与供应商。跨多个本地日自然交流（首轮可观察七天），先看桌面或手机体验，再用[生活接口](../backend/entrypoints/http/routes/companion_life.py)核对事项与成果。

- 用不同人设、记忆和作息回放同一互动，观察自主行动、跨日接续、沉默、未接听、回应和话题延续。
- 区分计划、虚拟情境、实际行动与成果。核对私下经历的分享授权及阅读、创作对选择、交流或日记的影响。
- 覆盖临时安静、全屏、离线、换号、跨设备重放和留言去重。用可控时钟检查入睡、打断、回睡、自然醒、错过过渡和夏令时。
- 在隔离环境模拟用户暂停、重启、执行位占用、供应商结果未知或迟到。按原请求恢复，核对费用与成果。

自然观察和故障注入分开留证，脱敏记录人工介入、配置变化、失败和未覆盖项。

## 桌面实机验收

在图形会话检查开发包与发行包，记录系统、Electron、架构、屏幕、缩放和权限。图层、输入或恢复失败时退回窗口模式，保留恢复记录。

| 平台 | 实机检查 |
|---|---|
| 两端输入 | 混合缩放、原生图标整理、拖放、透明命中、头像菜单、前台焦点、全屏、拔屏、锁屏与休眠。核对应用目录、激活、跨屏定位与迁移、关窗保存提示 |
| 两端交接 | 双向切换窗口与桌面。覆盖录音或上传阻断、取消、换号、退出和崩溃，核对草稿、阅读位置、未读未听、开播与失败回退 |
| macOS | 分测 arm64、x64，验证缺文件或架构不符时的回退、正式签名与公证。核对 Finder、系统 Dock、菜单栏、Spaces、本屏激活、辅助功能授权与撤销降级 |
| Windows 桌面 | 应用、helper、DLL 与 manifest 架构匹配，无外部 VC／UCRT 依赖。测试现代图标层与传统 WorkerW、负坐标、竖屏、工作区预留、输入法和头像首击，其他屏幕仍可用 |
| Windows 托盘 | 在窄屏、不同主题、缩放与图标数量下对照原生画面，实测系统按钮、溢出菜单和 Win+B。改透明样式时覆盖正式入口冷启动、自动恢复、同一 Explorer 连续进出 30 次、升级和任务栏重建，记录组件哈希、阶段耗时和恢复结果 |
| Windows 恢复 | 验证热键冲突，分别停止主进程、renderer、host、guardian。核对 AppBar、样式、任务栏与壁纸的恢复，重启检查未完成的恢复记录 |
| Windows Dock | 固定项、打包应用、重扫、模态、前台竞争、Jump List 和 DWM 预览。失效窗口或菜单不得误启动，预览、右键、拖放、滚动后释放资源 |

## 常驻影像验收

在 Windows 和 macOS 桌面用多套造型、两个环境、静图和多段合格循环检查备片顺序、任务去重、能力缺失、重启和供应商结果未知。

| 场景 | 验收依据 |
|---|---|
| 运动 | 桌面原速连播待机视频至少十轮。微动可辨，姿态、视线、支撑、持物稳定，节奏与接点自然。持续活动保留必要动作，纯环境有局部动态，单次动作完整 |
| 重做与升级 | 核对冻结首帧、切换回执和旧文件回收。照片、已分析环境图升级视频后检查身份、穿戴、运动与接点。作品入口和壁纸随成品切换。覆盖排队时重新分析、损坏时显示封面、原图续作和已分享附件回看 |
| 日常接续 | 让模型先用库存安排活动、小歇与继续，再跨光线边界提前备片。对照计划、可见画面和开播回执，检查续排慢或失败、制作未就绪、换装、手动覆盖、锁屏跨段、恢复及睡醒。确认私人活动不外露，回放不改变生活记录。 |
| 选择与回退 | 将有同环境循环的静图设为默认壁纸，检查待机、重连和模式交接仍显示所选作品。另测锁屏、安睡和起身配对、活动结束、缺素材、解码失败时的同场景回退与视频壁纸恢复 |
| 点播与多端 | 设默认壁纸，连续点播两段循环视频再换壁纸。两段各播一遍再回最新选择。临时图片首帧确认后累计显示五秒，暂停不计时。用实际首帧核对两端「当前呈现」，从手机作品库验证换装成功、失败及纯环境壁纸的默认标记 |

## 构建安装器

目标系统需 Rust、Cargo 和原生工具链。[构建脚本](build.py)改写版本和 Runner 锁文件，构建桌面包与 wheel，重建暂存载荷并隔离安装校验 wheel，再打包 Tauri 安装器。

```sh
uv run --no-project --python 3.13 python scripts/build.py --version 1.2.3
```

- 替换示例版本，默认输出 `release/SpiritAgent-Setup-<版本>.dmg` 或 `.exe`。复用产物须匹配版本、架构和 wheel，保留桌面包旁的 `.runner-sha256`。单独校验用 `uv run --no-project --python 3.13 python scripts/check_runner_package.py --wheel 路径`。
- 单独打包 Client 先执行 `pnpm --dir client build`。macOS 运行 `pnpm --dir client exec electron-builder --dir --mac --arm64`，x64 改用 `--x64`。[打包钩子](../client/scripts/after-pack.cjs)核对架构并处理应用身份。[公证钩子](../client/scripts/notarize.cjs)读取 `APPLE_NOTARY_PROFILE` 或 Apple ID／API key 组合。构建脚本签名参数只作用于桌面包，安装器签名与公证需另验。
- 更新[母图](../client/assets/icon.png)保留 alpha，同步 ICO、ICNS 和[安装器图标](../installer/src-tauri/icons/)，检查成包效果。

## 发布

- 推送 `vX.Y.Z` 标签触发[发布工作流](../.github/workflows/release.yml)。双平台安装器和说明就绪后发布 GitHub Release。已有 Release 更新标题、说明和产物，保留发布状态。CI 未配置平台证书签名或 macOS 公证。
- [发布说明](gen_release_notes.py)将提交主题和正文发送给模型。配置 `LLM_API_KEY`、`LLM_BASE_URL`（含 `/v1`）和 `LLM_MODEL_NAME`，CI 用同名 secrets。手动生成用 `uv run --project backend --locked python scripts/gen_release_notes.py v1.3.0 --from-tag v1.2.0`，省略起点自动查找上一版。
- 各端从同一提交同步发布。[Backend 镜像](../backend/Dockerfile)含手机页和管理端，需单独部署。切换前停接新任务并处理在途工作，升级后核对数据和草稿再开放写入。
