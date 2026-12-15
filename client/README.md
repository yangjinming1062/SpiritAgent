# Client 桌面端

Electron [主进程](main/README.md)管理账户、连接、窗口和 Runner。[渲染层](renderer/README.md)负责交互，各窗口内存独立。

| 任务 | 入口 |
|---|---|
| 登录、换号、手机授权 | [账户网关](main/README.md#账户与网关)、[视图清理](renderer/app/workflows/account-lifecycle.ts)、[扫码与撤权](renderer/features/settings/remote/remote-page.tsx) |
| 精灵、桌面与 Dock | [窗口交接](main/README.md#窗口与桌面)、[Windows 宿主](desktop-windows/README.md)、[macOS 模块](desktop-macos/README.md) |
| 对话、生活与创作 | [会话与生活](renderer/README.md#会话与生活)、[形象与呈现](renderer/README.md#形象与呈现) |
| 本机工具与设置 | [Runner 与配置](main/README.md#runner-与配置)、[偏好界面](renderer/features/settings/) |
| 构建与边界 | [Windows 安装与卸载](scripts/nsis-installer.nsh)、[打包入口](tsup.config.ts)、[依赖检查](scripts/architecture-rules.mjs)、[IPC 契约](shared/ipc/contracts.ts)、[窗口权限](shared/ipc/bridge.ts) |

## 跨窗口状态

主进程同步显隐和几何。首帧主题取自启动参数，随后按账户更新。换窗通过[账户快照](renderer/app/workflows/app-ui-state.ts)交接页面、草稿与阅读位置。网关快照直接回复请求窗口，广播给其余业务窗口。

## 本地缓存

- [历史](main/ipc/session-history-disk-cache.ts)按账户与会话串行写入，读取期间的编辑和失效优先。磁盘快照没有网关游标，首次仍须同步。[收听和断点](main/ipc/voice-playback-store.ts)保留至移除账户。
- [资产](main/ipc/asset-disk-cache.ts)按账户隔离。[缓存键](shared/asset-url.ts)忽略签名和过期时间，保留版本与用途。同会话、同凭据可合并下载。资产和固定试听先[校验](main/ipc/media-record.ts)再落盘。临时故障可用副本，资产返回 404 或 410 时删除副本。
