# Windows 桌面宿主

Rust helper 管理 Explorer 挂载、任务栏、工作区和窗口操作。Electron 主进程通过 [宿主端口](../main/lifecycle/explorer-desktop-host.ts)调用。进程模式和命令以 [main.rs](src/main.rs) 为入口。

| 改动 | 入口 |
|---|---|
| 接管与会话 | [windows.rs](src/windows.rs)、[session.rs](src/windows/session.rs)、[command.rs](src/windows/command.rs) |
| 窗口、进程和显示器识别 | [identity.rs](src/windows/identity.rs)、[geometry.rs](src/windows/geometry.rs) |
| 运行窗口与预览 | [applications.rs](src/windows/applications.rs)、[dock_preview.rs](src/windows/dock_preview.rs) |
| 原生托盘和样式 | [tray.rs](src/windows/tray.rs)、[tray_placement.rs](src/windows/tray_placement.rs)、[tray-style.cpp](tray-style/tray-style.cpp) |
| 工作区与恢复 | [workspace.rs](src/windows/workspace.rs)、[journal.rs](src/windows/journal.rs) |

## 挂载与输入

接管以当前 Explorer 层级和实际像素为准，背景在原生图标下方，交互层只命中已登记区域。所有系统改动限交互屏，现有图标、菜单和输入继续由 Explorer 处理。托盘投影使用实测几何和滚动裁剪。应用层确认视图就绪后才提交系统接管。

运行窗口操作重新核验会话、虚拟桌面、目标身份与当前输入。失效的焦点授权必须重取，歧义或超时保留实际状态。关窗回执表示请求投递，保存提示仍由原程序处理。

窗口目录用 WinEvent 更新受影响的窗口，虚拟桌面切换、事件溢出和强制刷新重新枚举。完整快照按递增代次发布，主进程校验大小、连续性和窗口身份唯一性。

宿主在本地管道上接收带期限的命令。控制帧上限为 64 KiB，窗口和 Jump List 任务快照上限为 2 MiB。单次操作超时结束该请求，管道损坏或心跳失效触发恢复。Jump List 的文件和 COM 读取由单个工作线程执行。已取消或过期的启动请求丢弃读取结果，正在执行的读取退出后释放工作线程名额。

## 恢复

- guardian 和紧急恢复键 Ctrl+Alt+Shift+D 就绪后才允许接管。宿主通过内核事件通知心跳，journal 保存接管前的系统原值。恢复与系统写操作共享互斥锁，恢复前重核窗口和进程身份。
- 停止接管时依次撤销样式及位置约束、注销 AppBar、恢复任务栏与壁纸。Explorer 重建后重新识别。接管或恢复失败时退回窗口模式并保留诊断。
- journal 损坏或丢失时，仍存活的宿主可以用本会话的原值恢复，并记录磁盘异常。guardian 独立恢复需要可读且身份匹配的 journal。
- 同时强制终止所有恢复进程时，待恢复记录由下一次启动处理。Explorer 已加载的 DLL 保留到进程退出，升级使用构建 hash 对应的新文件。

## 构建

需要 Rust 1.85+、Visual Studio 2022+ 目标架构 C++ 工具以及含 C++/WinRT 的 Windows SDK。在 Windows 仓库根执行：

```sh
pnpm --dir client build:native
```

[helper 构建](../scripts/build-desktop-host.cjs)和[托盘样式构建](../scripts/build-desktop-tray-style.cjs)产出对应 Electron 架构的二进制和 DLL manifest。复用产物须匹配输入 hash。最终包验证当前 manifest 与架构、普通和延迟导入，确保无外部 VC／UCRT 运行库。重编主进程或 preload 前先退出桌面接管。

## 安全运行检查

`check-runtime` 只检查可执行文件加载，成功输出 `runtime_ready`。`display-bounds` 和 `tray-probe` 只读查询。`SPIRITAGENT_DESKTOP_PROBE=1` 会实际挂载背景，保留原任务栏及工作区。正式接管的输入、图层、托盘、工作区和异常恢复须实机验收。
