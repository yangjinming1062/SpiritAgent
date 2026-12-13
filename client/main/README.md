# Client 主进程

[应用入口](entry.ts)管理启停，[服务](entry/services.ts)装配进程资源，[IPC](entry/ipc.ts)注册接口。

| 改动 | 入口 |
|---|---|
| 单实例、平台和退出 | [单实例](lifecycle/single-instance.ts)、[平台策略](lifecycle/platform.ts)、[退出](lifecycle/app-quit.ts) |
| API 和授权 | [连接](ipc/connection.ts)、[允许清单](security/api-allowlist.ts)、[窗口权限](security/hardening.ts) |
| 窗口桥 | [普通窗口](preload.ts)、[受限背景](preload-background.ts) |
| 媒体 | [附件](ipc/files.ts)、[上传](ipc/media.ts)、[合成与试听](ipc/tts.ts)、[通话](ipc/realtime-voice.ts)、[音频输出](lifecycle/audio-output.ts) |

文件读取须核对本进程的选择或拖拽授权与文件描述符。跨窗口传递附件用途，不传递读取权限。换号取消媒体请求，上传不自动重试。通话绑定拨号文档，导航或销毁时断开。蓝牙输出由独立隐藏窗口跨账户保活，预热失败后可重建，退出释放。

## 账户网关与窗口订阅

[会话](backend/session.ts)就绪后恢复凭据。[登录与续签](ipc/auth.ts)按会话合并刷新，与换号、登出串行。失效后通知窗口并停止对应的 Runner、网关和媒体请求。

[账户网关](backend/gateway.ts)持有连接与在途工具，[窗口](ipc/gateway.ts)按权限订阅。关窗保留已受理调用，换号隔离迟到结果。唤醒先探测连接，重连后按原调用身份查日志、补交未决结果。工具清单缺回执时按最新清单有限重试。

## 窗口与几何

[窗口](lifecycle/surfaces.ts)提供真实几何，[精灵](ipc/sprite.ts)管理跨屏位置，[快捷键](ipc/shortcuts.ts)报告冲突。Windows 透明主窗保存展开和还原矩形，排除通话临时尺寸。生活区还需核对实际舞台布局。

[精灵输入](lifecycle/sprite-input.ts)在显隐变化、崩溃或挂起后恢复穿透。焦点变化只传递真实指针，仅精灵渲染层可按命中结果关闭穿透。

## 桌面承载与恢复

[串行交接](lifecycle/desktop-presentation.ts)协调[桌面窗口与恢复标记](lifecycle/desktop/)和[宿主](lifecycle/desktop-host.ts)。平台接入见 [Windows](lifecycle/explorer-desktop-host.ts) 和 [macOS](lifecycle/desktop-macos-host.ts)。

- [视图快照](ipc/ui-state.ts)按账户交接。录音、上传和待确认提交可阻止切换。目标须在预算内恢复页面并确认宿主就绪，之后才获得写入资格。失败时恢复仍属当前账户的来源窗口。
- [背景运行时](lifecycle/desktop-background-runtime.ts)核对媒体、账户与呈现代次。布局使用逻辑坐标，原生附着使用实测坐标。仅真实输入或显式导航可移交焦点。
- 换号、撤权、交互屏失效或渲染崩溃可回退窗口模式，保留首选屏。先恢复系统再销毁窗口，退出期继续处理恢复上报，确认前保留诊断与恢复记录。

## Dock 与应用目录

[Dock](ipc/desktop-dock.ts)合并本机固定项和运行状态，[应用目录](ipc/desktop-app-catalog.ts)负责扫描及图标。窗口只持扫描或桌面会话内有效的 ID。可展示旧快照，启动应用和操作窗口时重新核验目标。

## 配置镜像

[配置接口](ipc/runner-config.ts)只向主窗口和交互桌面提供可编辑项。同一批变更一起校验和落盘，执行器未确认时可按原值重试。[私有文件](shared/lib/runner-config-store.ts)一并提交本机镜像与账户待上传项，[同步器](shared/lib/config-sync.ts)按键确认。磁盘队列独立于 Runner RPC。迟到的云端基线保留本地待传编辑，重启或重新登录原账户后继续上传。换号隔离内存，移除账户清除其待传项。

## Runner 生命周期

[实例](ipc/runner.ts)归登录会话所有。[桥](runner/bridge.ts)同步配置和清单后开放新调用。断连使旧清单失效，换号后仅原会话可取消旧调用。停止失败保留句柄，退出预算包含强制终止。开发使用可编辑安装，已安装环境由 Installer 修复。

## 构建与验证

主入口为 ESM，沙盒 preload 为 CJS。用真实页面检查桥权限，覆盖错误 sender、换号、迟到回包和退出超时。实机检查焦点、层级、恢复、蓝牙首字及 macOS 钥匙串和本地网络授权。
