# Installer 安装与修复

Tauri 安装器内含桌面包、Runner wheel 和平台脚本。[启动](src-tauri/src/lib.rs)时仅 macOS 检查完成标记、桌面应用和 Runner，健康则直接启动。强制修复时给完整安装器加 `--repair` 跳过此检查。

| 平台 | 默认 Home | 桌面应用 | 安装脚本 |
|---|---|---|---|
| Windows | `%LOCALAPPDATA%\SpiritAgent` | `%LOCALAPPDATA%\Programs\SpiritAgent` | [PowerShell 5.1](install.ps1)，保留 UTF-8 BOM |
| macOS | `~/Library/Application Support/SpiritAgent` | `/Applications/SpiritAgent.app` | [Bash](install.sh) |

[Home](src-tauri/src/paths.rs)可由 `SPIRITAGENT_HOME` 覆盖。日志在其下的 `logs/bootstrap-installer.log`。改路径须同步两端脚本和桌面端定位。

- [安装流程](src-tauri/src/bootstrap.rs)先[准备 Runner](install_runner.py)。wheel 内含依赖锁和哈希，安装 uv、Python 与依赖可能需要联网。桌面包的 `runner-wheel.sha256` 对应 Home 下 `runner/envs/<哈希>`。
- 切换桌面包失败时保留旧应用对应的 Runner。Windows NSIS 开始替换后延迟响应取消。[重试](src/routes/failure.tsx)须复查实际产物。
- Windows NSIS 升级保留本地数据。普通卸载会尝试删除整个默认 Home，锁定文件可延至重启清理，自定义 Home 需另行处理。

在目标平台用[完整载荷](src-tauri/src/embedded_payload.rs)验证首装、修复、取消、失败重试和 macOS 直接启动，检查签名及桌面与 Runner 启动。运行 Cargo 测试前须[暂存载荷](src-tauri/build.rs)，将 `SPIRITAGENT_HOME` 指向专用临时目录。
