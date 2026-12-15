# Client 主进程

[入口](entry.ts)管理启停，[服务](entry/services.ts)装配资源，[IPC](entry/ipc.ts)注册接口。主入口用 ESM，沙盒 preload 用 CJS。[普通窗口](preload.ts)、[背景](preload-background.ts)与[头像菜单](preload-avatar-orbit.ts)分别暴露桥接口，主进程核验[发送方](security/ipc-trust.ts)和 [API 允许清单](security/api-allowlist.ts)。

## 账户与网关

[会话](backend/session.ts)恢复凭据。[鉴权](ipc/auth.ts)合并同会话续签，与换号、登出串行。凭据失效时通知窗口，停止对应网关、Runner 和媒体请求。

[网关](backend/gateway.ts)持有连接和在途调用，窗口按权限订阅。关窗保留已受理调用，换号隔离迟到结果。唤醒先探测连接，重连后按原调用查日志、补交结果。工具清单缺回执时按最新清单有限重试。

## Runner 与配置

- [Runner](ipc/runner.ts)归登录会话所有。[桥](runner/bridge.ts)同步配置和清单后开放调用，断连即撤销旧清单。仅原会话可取消旧调用。停止失败保留句柄，[退出](lifecycle/app-quit.ts)预算须含强制终止。开发用可编辑安装，已安装环境由 Installer 修复。
- [配置](ipc/runner-config.ts)仅向主窗与交互桌面开放可编辑项。整批校验后将镜像和待传项写入同一[私有文件](shared/lib/runner-config-store.ts)。Runner 未确认可重试原值，离线时下次握手全量同步。
- [云端同步](shared/lib/config-sync.ts)独立于 Runner，按配置项确认。迟到的云端快照不能覆盖待传编辑。换号隔离内存，重启或重新登录原账户后续传，移除账户时清除其待传项。

## 窗口与桌面

- [主窗](lifecycle/surfaces.ts)提供实际几何，生活区可见性还取决于舞台布局。Windows 保存展开与还原矩形，排除通话临时尺寸。[精灵](ipc/sprite.ts)支持跨屏，[快捷键](ipc/shortcuts.ts)报告冲突。
- 显隐切换、崩溃或挂起后恢复[鼠标穿透](lifecycle/sprite-input.ts)。焦点变化只转发真实指针，只有精灵渲染层可按命中结果关闭穿透。
- [模式交接](lifecycle/desktop-presentation.ts)串行执行。录音、上传或提交待确认时可阻止切换。目标在限时内恢复[视图](ipc/ui-state.ts)并确认[宿主](lifecycle/desktop-host.ts)就绪才可写入。失败时仅恢复当前账户的来源窗口。
- [背景](lifecycle/desktop-background-runtime.ts)校验媒体、账户和呈现代次。布局用逻辑坐标，原生挂载用实测坐标。仅真实输入或显式导航可移交焦点。
- 换号、撤权、交互屏失效或渲染崩溃可退回窗口模式，保留首选屏。先恢复系统再销毁窗口。退出时继续接收恢复上报，确认前保留[恢复记录](lifecycle/desktop/)和诊断。
- [Dock](ipc/desktop-dock.ts)合并固定项与运行状态。[应用目录](ipc/desktop-app-catalog.ts)可展示旧快照，但扫描或桌面会话过期后 ID 失效，启动或操作前重验目标。

## 媒体与验证

[文件读取](ipc/files.ts)核对本进程的选择或拖拽授权及文件描述符，跨窗只传附件用途。换号取消媒体请求，[上传](ipc/media.ts)不自动重试。[通话](ipc/realtime-voice.ts)票据留在主进程，音频只给拨号文档。导航、销毁或锁屏即断开。[音频输出](lifecycle/audio-output.ts)用隐藏窗跨账户保活，预热失败可重建，退出释放。

用真实页面验证桥权限、错误发送方、换号、迟到回包与退出超时。实机核对焦点、层级、恢复、蓝牙首字及 macOS 钥匙串与本地网络授权。
