# Client 主进程

[entry.ts](entry.ts)管理启停，[services.ts](entry/services.ts)装配进程资源，[ipc.ts](entry/ipc.ts)注册接口。服务在装配时创建，`main/shared` 提供通过端口接入的主进程公共代码。跨进程契约位于 [client/shared/ipc](../shared/ipc/)。

| 改动 | 入口 |
|---|---|
| 单实例、平台策略和退出 | [single-instance.ts](lifecycle/single-instance.ts)、[platform.ts](lifecycle/platform.ts)、[app-quit.ts](lifecycle/app-quit.ts) |
| 凭据、API 权限、用户选定文件 | [session.ts](backend/session.ts)、[connection.ts](ipc/connection.ts)、[api-allowlist.ts](security/api-allowlist.ts)、[hardening.ts](security/hardening.ts) |
| 渲染桥与音频输出 | [preload.ts](preload.ts)、[preload-background.ts](preload-background.ts)、[audio-output.ts](lifecycle/audio-output.ts) |
| 媒体上传、合成与附件 | [media.ts](ipc/media.ts)、[files.ts](ipc/files.ts) |

只在应用 ready 后访问凭据。文件读取须经当前进程登记的选择或拖拽授权。跨窗口交接的附件只携带使用意图。macOS 的钥匙串和本地网络权限在图形会话验证。

媒体读取绑定已核验的文件描述符。切换或移除账户时取消其媒体请求，上传请求不自动重试。

蓝牙音频由全应用唯一的隐藏窗口预热并持续保活，切换窗口或账户保留输出，退出释放。预热失败后下次播放可重建，首字听感须实机试听。

## 账户网关与窗口订阅

[gateway.ts](backend/gateway.ts)持有账户连接及在途工具，[窗口 IPC](ipc/gateway.ts)交付受限订阅。关窗后连接和已受理调用继续。换号清理旧连接和迟到结果。唤醒时探测现有连接，探测失败才重新建连。工具清单同步缺回执时按最新清单有界重试。重连通过调用日志查询并补交未决结果，调用保持原身份。

[会话](backend/session.ts)在旧凭据仍有效时重试短暂的续签故障。后台确认失效后由主进程通知窗口并停止该账户的 Runner、网关及媒体请求。

## 窗口与几何

[surfaces.ts](lifecycle/surfaces.ts)管理生命周期和真实几何，[sprite.ts](ipc/sprite.ts)管理精灵跨屏位置，[shortcuts.ts](ipc/shortcuts.ts)报告快捷键冲突。Windows 透明主窗由自身保存展开和还原矩形，实时通话的临时尺寸不参与持久化。生活区资格取原生窗口状态与渲染层的实际舞台布局。

精灵窗默认鼠标穿透：显隐、渲染进程崩溃或挂起后由 [sprite-input.ts](lifecycle/sprite-input.ts) 复位穿透；焦点变化只把真实光标交给渲染层，由渲染层按命中区域决定是否重新捕获。只有精灵窗渲染层能关闭自身穿透。

## 桌面承载与恢复

[desktop-presentation.ts](lifecycle/desktop-presentation.ts)负责串行交接，[desktop/](lifecycle/desktop/)管理窗口、资格和恢复标记，[desktop-host.ts](lifecycle/desktop-host.ts)装配 [Windows helper](lifecycle/explorer-desktop-host.ts) 或 [macOS 模块](lifecycle/desktop-macos-host.ts)。

- [视图快照](ipc/ui-state.ts)按账户保存页面、草稿与阅读位置。录音、上传和待确认的消息提交可阻止交接。桌面界面和页面加载均须在准备预算内完成。目标确认恢复且宿主就绪后，主进程才移交写入资格。切换失败恢复仍属于当前账户的来源窗口。
- [背景运行时](lifecycle/desktop-background-runtime.ts)关联媒体、账户和呈现代次。逻辑坐标用于布局，原生附着使用实测坐标。焦点只响应真实输入或显式导航。
- 停止宿主并恢复系统后再销毁窗口。退出期继续处理恢复上报。换号、撤权、交互屏失效或渲染崩溃可退回窗口模式。诊断和恢复记录保留至确认恢复，首选屏独立于临时回退屏。

## Dock 与应用目录

[desktop-dock.ts](ipc/desktop-dock.ts)装配固定项和运行投影，[desktop-app-catalog.ts](ipc/desktop-app-catalog.ts)管理扫描与图标。渲染层使用绑定扫描或桌面会话的不透明 ID。启动和窗口操作重新核验目标。旧快照可以留作展示，授权使用当前状态。固定配置属于本机。

## 配置镜像

[runner-config.ts](ipc/runner-config.ts)限制完整配置与路径操作的窗口权限。[runner-config-store.ts](shared/lib/runner-config-store.ts)在私有文件中同时提交配置镜像与账户待上传项，[config-sync.ts](shared/lib/config-sync.ts)按键确认上传。排队的编辑绑定提交时的账户，磁盘队列独立于 Runner RPC。迟到的云端基线与待上传项合并，未确认的修改在重启或重新登录原账户后继续上传。切换账户先隔离内存镜像，移除账户时清除其待上传项。

## Runner 生命周期

[runner.ts](ipc/runner.ts)管理运行实例和端点，[bridge.ts](runner/bridge.ts)串行推配置、取清单。首次连接、重连和配置变更在配置与工具清单一致后开放新调用。断连使旧清单失效，已受理调用仍可查询或取消。停止失败时保留进程句柄供重试，应用退出预算覆盖 Runner 的强制终止阶段。开发使用可编辑安装，已安装环境由 Installer 修复。

## 构建与验证

[`tsup`](../tsup.config.ts) 输出 ESM 主入口和供沙盒使用的 CJS preload。改桥需加载实际页面检查，改权限和关闭链需覆盖错误 sender、换号、迟到回包与退出超时。原生焦点、层级及恢复按目标平台实机验证。
