# Windows 桌面宿主

[主进程](../main/lifecycle/explorer-desktop-host.ts)通过标准输入输出管道控制 [Rust 宿主](src/main.rs)。[命令](src/windows/command.rs)带期限，控制帧上限 64 KiB，窗口与 Jump List 快照上限 2 MiB。普通超时只结束该请求，管道损坏或心跳失效触发恢复。

## 接管与恢复

1. [会话](src/windows/session.rs)用[恢复日志](src/windows/journal.rs)保存系统原值。守护进程与紧急恢复键 `Ctrl+Alt+Shift+D` 就绪后才允许接管，视图就绪后才提交。宿主通过内核事件发送心跳。
2. 只接管交互屏。按 Explorer [层级](src/windows/layers.rs)和[实际像素](src/windows/geometry.rs)将背景挂到图标下，交互层只命中登记区域。图标、菜单和原生输入仍归 Explorer。[托盘](src/windows/tray.rs)按实测几何和滚动范围裁剪。Explorer 重建后重新识别。
3. [恢复](src/windows.rs)与系统写入共用互斥锁。重验[窗口和进程身份](src/windows/identity.rs)，撤销[样式](tray-style/tray-style.cpp)与位置约束，注销 [AppBar](src/windows/workspace.rs)，恢复任务栏和壁纸。接管或恢复失败时退回窗口模式并保留诊断。

日志缺失或损坏时，存活宿主可用本会话原值恢复并记录异常。守护进程独立恢复要求日志可读且身份匹配。所有恢复进程都被终止时，下次启动处理待恢复记录。

## 窗口与输入

- [窗口目录](src/windows/applications.rs)按 WinEvent 增量更新。切换虚拟桌面、事件溢出或强制刷新时全量枚举。主进程检查完整快照大小、代次连续性与窗口 ID 唯一性。
- [激活](src/windows/activations.rs)、[预览](src/windows/dock_preview.rs)等操作重验会话、虚拟桌面、目标和当前输入。焦点授权失效须重取。歧义或超时先查窗口状态。关闭回执只确认投递，原应用处理保存提示。
- [Jump List](src/windows/jump_lists.rs)串行读取文件和 COM。启动请求取消或过期后丢弃结果，读操作退出才释放线程名额。

## 构建

Windows 需 Rust 1.85+、Visual Studio 2022+ 目标架构 C++ 工具及含 C++/WinRT 的 Windows SDK。先退出桌面接管再重编主进程或 preload。

在仓库根执行 `pnpm --dir client build:native`。核对[宿主](../scripts/build-desktop-host.cjs)、[托盘 DLL 与清单](../scripts/build-desktop-tray-style.cjs)匹配 Electron 架构和输入哈希。检查正式包普通及延迟导入，排除外部 VC／UCRT 依赖。Explorer 退出前可保留旧 DLL，升级按哈希用新文件。

`check-runtime` 返回 `runtime_ready` 仅说明可加载。`display-bounds` 和 `tray-probe` 只读。`SPIRITAGENT_DESKTOP_PROBE=1` 会实际挂载背景，保留任务栏与工作区。正式接管和恢复须实机验证。
