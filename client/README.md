# Client

Electron 桌面端。[主进程](main/README.md)持有账户、连接、窗口和 Runner，[渲染层](renderer/README.md)负责交互。原生宿主见 [Windows](desktop-windows/README.md) 与 [macOS](desktop-macos/README.md)。

## 任务入口

| 改动 | 入口 |
|---|---|
| 登录、换号、网关 | [账户网关](main/README.md#账户网关与窗口订阅)、[账户切换](renderer/app/workflows/account-lifecycle.ts) |
| 窗口、精灵、桌面、Dock | [几何](main/README.md#窗口与几何)、[宿主恢复](main/README.md#桌面承载与恢复)、[Dock](main/README.md#dock-与应用目录) |
| 对话、语音、生活、创作 | [渲染层](renderer/README.md#分层与目录)、[依赖检查](scripts/architecture-rules.mjs) |
| Runner | [生命周期](main/README.md#runner-生命周期)、[配置镜像](main/README.md#配置镜像) |
| 安装、预加载 | [Windows 安装与卸载](scripts/nsis-installer.nsh)、[构建配置](tsup.config.ts)、[通道契约](shared/ipc/contracts.ts)、[窗口权限](shared/ipc/bridge.ts) |

## 窗口与主题

各窗口内存独立。页面、草稿和阅读位置通过账户快照交接，显隐和几何由主进程同步。首帧主题来自启动参数，随后按账户更新。原生透明、拖拽命中和多屏坐标需实机验证。

## 资产与历史缓存

- [资产](main/ipc/asset-disk-cache.ts)按账户隔离。[缓存键](shared/asset-url.ts)忽略签名和过期时间，保留版本参数。同一会话与凭据下合并下载。资产和固定试听按[媒体记录](main/ipc/media-record.ts)校验后落盘。临时故障可用本地副本，404 和 410 清除副本。
- 网关快照由发起窗口接收回执，其余业务窗口接收广播。主进程按账户和会话串行[写入历史](main/ipc/session-history-disk-cache.ts)，读取期间的编辑和失效优先。磁盘历史不能代替网关的重放游标。[收听与断点](main/ipc/voice-playback-store.ts)保留至删除账户。
- [背景字节](main/lifecycle/desktop-background-runtime.ts)与[播放器](renderer/app/windows/desktop/player/engine.ts)分别在换号或退出桌面时释放。

## 远程网页

[设备授权页](renderer/features/settings/remote/remote-page.tsx)管理扫码、授权和撤销。手机页面由 Backend 独立托管。
