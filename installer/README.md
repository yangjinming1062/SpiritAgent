# Installer

Tauri 安装器负责首装、覆盖安装和修复。macOS 在现有环境健康时还可直接启动桌面应用。

## 任务入口

| 改动 | 入口 |
|---|---|
| 启动、阶段编排和取消 | [lib.rs](src-tauri/src/lib.rs)、[bootstrap.rs](src-tauri/src/bootstrap.rs)、[store.ts](src/store.ts) |
| 平台安装与 Runner | [install.sh](install.sh)、[install.ps1](install.ps1)、[install_runner.py](install_runner.py) |
| 路径、资源打包和校验 | [paths.rs](src-tauri/src/paths.rs)、[embedded_payload.rs](src-tauri/src/embedded_payload.rs)、[build.rs](src-tauri/build.rs) |
| 失败与重试 UI | [failure.tsx](src/routes/failure.tsx) |

## 安装与修复

| 用途 | 操作或位置 |
|---|---|
| 强制修复 | 用完整安装器加 `--repair`。macOS 常规启动先检查完成标记、桌面应用和 Runner 健康 |
| 安装 Home 与日志 | Windows `%LOCALAPPDATA%\SpiritAgent`，macOS `~/Library/Application Support/SpiritAgent`。可由 `SPIRITAGENT_HOME` 覆盖。日志在 Home 下 `logs/bootstrap-installer.log` |
| 桌面应用 | Windows `%LOCALAPPDATA%\Programs\SpiritAgent`，macOS `/Applications/SpiritAgent.app` |
| Runner 环境 | Home 下 `runner/envs/`，由桌面包中的 `runner-wheel.sha256` 定位 |
| 跳过可选载荷 | 在 Home 放置 `.no-bundled-skills`，同时跳过技能与 OfficeCLI |

- 安装器内含桌面包、Runner wheel、脚本和技能，安装 uv、Python、依赖及可选 OfficeCLI 可能需要联网。改路径同时核对安装器、两端脚本和桌面端定位。
- 桌面切换失败时保留原应用匹配的 Runner。Windows NSIS 已开始替换时等待当前阶段结束再取消。重试重新检查实际产物。PowerShell 5.1 入口保留 UTF-8 BOM。
- Windows 卸载会清除默认 Home 中的凭据、配置、缓存、日志、Runner 与技能。自定义 Home 需单独处理，Explorer 锁住的 DLL 可在重启后清理。

## 内置技能文档

[skills](skills/) 是随包交付的运行时文档。主说明归 `SKILL.md`，平台差异与深度流程放 `references/`，由运行时按需读取。变更时核对引用、平台授权、作者与许可证。

## 验证

用完整载荷在目标平台验证首装、修复、取消、失败重试与 macOS 快路径，检查签名、桌面和对应 Runner 实际可启动。运行 Cargo 测试前把 `SPIRITAGENT_HOME` 指向专用临时目录并暂存完整载荷。
