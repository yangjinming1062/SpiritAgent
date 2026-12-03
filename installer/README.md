# Installer

Tauri 安装器负责首次安装、覆盖安装和环境修复。macOS 安装器也可在已安装环境健康时直接启动桌面端。

## 任务入口

| 修改任务 | 入口 |
|---|---|
| 启动、快路径及修复 | [lib.rs](src-tauri/src/lib.rs)、[bootstrap.rs](src-tauri/src/bootstrap.rs) |
| 安装、取消和事件 | [install.sh](install.sh)、[install.ps1](install.ps1) 定义阶段，[powershell.rs](src-tauri/src/powershell.rs) 管进程，[events.rs](src-tauri/src/events.rs) 与 [store.ts](src/store.ts) 连接编排和 UI |
| 路径与内嵌载荷 | [paths.rs](src-tauri/src/paths.rs)、[install_script.rs](src-tauri/src/install_script.rs)、[embedded_payload.rs](src-tauri/src/embedded_payload.rs)、[build.rs](src-tauri/build.rs) |
| 界面与光效 | [ambience.tsx](src/components/ambience.tsx)、[halo.tsx](src/components/halo.tsx)、[egg.tsx](src/components/egg.tsx)、[light-core.tsx](src/components/light-core.tsx)、[styles.css](src/styles.css)；光效只表达真实阶段 |

## 资源与路径

载荷包含安装脚本、桌面包、单个 Runner wheel 和技能；构建期校验这些项齐全，缺项直接失败，避免产出装不上的安装器。uv、Python、Runner 第三方依赖及可选 OfficeCLI 仍可能联网下载，不能将载荷完整等同离线可安装。

脚本依次从开发仓库覆盖、Tauri resources 和内嵌 ZIP 查找。Tauri 配置把暂存文件显式映射到资源目录的 `payload/`，与脚本和载荷的运行时查找路径一致。`SPIRITAGENT_SETUP_DEV_REPO_ROOT` 只替换脚本，载荷从 resources 或内嵌 ZIP 读取。单 EXE 在本次安装专用的临时目录解压，所有阶段共用这份载荷，安装结束、失败或取消后释放。PowerShell 5.1 所需的 `install.ps1` UTF-8 BOM 必须按字节保留，`install.cmd` 仅用于开发。

| 内容 | 位置 |
|---|---|
| Home | 默认 Windows `%LOCALAPPDATA%\SpiritAgent`，macOS `~/Library/Application Support/SpiritAgent`；`SPIRITAGENT_HOME` 可覆盖 |
| Runner venv | 安装 Home 下 `runner/envs/<wheel 的 SHA-256>`，由桌面包内的 `runner-wheel.sha256` 定位 |
| 安装日志 | Home 下 `logs/bootstrap-installer.log` |
| 桌面应用 | Windows `%LOCALAPPDATA%\Programs\SpiritAgent`，macOS `/Applications/SpiritAgent.app` |

改变路径须同时核对 `paths.rs`、两端脚本和 Client 查找逻辑，不能只改安装写入端。

## 安装与修复

仅 macOS 在未指定 `--repair` 时尝试快路径。完成标记、桌面二进制和 Runner 包内 `python -I -m spirit_agent_runner --check` 均有效才启动并退出。探针超时或启动失败时进入安装界面。Windows 从桌面快捷方式启动。

两端脚本 manifest 定义准备、Python、Runner、桌面包、技能和完成阶段。每阶段使用独立进程。Runner 使用 uv 管理 Python 和独立 venv，优先已有 3.13、再 3.14，否则安装 3.13。准备阶段清除完成标记。[Runner 安装](install_runner.py)先在独立目录准备并检查环境，桌面包就位后自然选用随包指定的解释器。桌面替换失败或取消时，保留原客户端可用的 Runner。收尾核对已安装的桌面包后，写入完成标记并保留最近两次启用的环境。macOS 在目标卷复制应用，核对包标识、主执行文件、Electron 框架、应用资源包和桌面原生模块后，原子替换启动路径。复制或检查失败时保留原应用。桌面阶段结束或取消后清理暂存目录；若旧应用的权限阻止清理，日志给出待处理路径，已成功的替换继续收尾。

编排经 `-Manifest`／`-Stage` 调用脚本，环境变量 `SPIRITAGENT_BUNDLED_*` 与 `SPIRITAGENT_INSTALLER_FORMAT` 传递载荷。manifest 只解析带哨兵的单行 JSON，普通日志不能充当结果；阶段成败与原因经退出码及 stderr 回传。[失败页](src/routes/failure.tsx) 提供日志和重试入口。

取消与关闭均等待当前流程结束，包含 manifest 读取；关闭中拒绝新安装，重复关闭共用退出。Windows 的 NSIS 已开始替换桌面文件时，等待该阶段结束再停止后续安装。其余阶段的进程树尽力由 macOS 进程组／Windows Job Object 终止，失败回退只停脚本，残余输出读取有预算。取消可能留下半成品或已挂载 DMG；重试重新核对载荷和 Runner 健康状况。安装器独占安装目录，成功收尾时回收未启用的暂存环境。

## 平台与失败处理

| 范围 | 处置 |
|---|---|
| 依赖下载 | Runner 依赖可按 `SPIRITAGENT_PYPI_INDEX_URL`／`PIP_INDEX_URL` 或默认镜像回退；uv、Python、OfficeCLI 不共享该回退 |
| 技能与 OfficeCLI | `.no-bundled-skills` 同时跳过技能和 OfficeCLI。OfficeCLI 安装失败不阻断主体。 |
| 安装器副本 | 尽力复制到 Home 下 `spiritagent-setup[.exe]`。修复优先使用完整安装器加 `--repair` |
| macOS 签名 | 自拷贝清 quarantine 后检查，未签名或损坏 ad-hoc 可补签，证书签名只验不降级；桌面 `.app` 仅清扩展属性 |
| Windows 桌面 | Tauri 安装器运行内嵌 NSIS，卸载同时删除 Home 中的凭据、配置、缓存、日志、Runner 与技能，重装后重新激活；`SPIRITAGENT_HOME` 自定义位置不在清理范围，Explorer 映射的托盘样式 DLL 在该登录会话内仍被占用，需重启后手动删除。`install.ps1` 手动 ZIP 模式将用户提供的 ZIP 释放到 Home 下 `apps/SpiritAgent/` |

## 内置技能文档

`skills/` 是面向运行时 Agent 的载荷，按自身格式维护，默认包含 computer-use、officecli、ocr-and-documents。`SKILL.md` 留适用条件、流程和必要约束，平台差异及高级操作放 `references/` 并由 `skill_view(name, file_path)` 按需读取。

变更须保留平台、权限、作者和许可证，核对引用文件及 Client／Runner 解析；不默认加载整套参考资料，也不将领域检索或表达风格无条件加入随包技能。静态检查不能证明模型使用效果。

## 契约与验证

Tauri Rust 与前端 API 保持相同次版本，依赖变更同时更新 [Cargo.toml](src-tauri/Cargo.toml)、[package.json](package.json) 和锁文件。构建门禁隔离安装实际 wheel 并核入口、版本和静态定义；安装阶段再次健康检查，失败不继续。

按目标平台验证首装、修复、macOS 快路径、取消和失败重试，同时检查实际内嵌文件、路径与 BOM；签名、启动和进程树终止需要实机。运行 Cargo 测试前把 `SPIRITAGENT_HOME` 指向专用临时目录并先暂存完整载荷。
