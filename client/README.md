# Client

Electron 桌面应用。[主进程](main/README.md)持有凭据、连接、窗口、Runner 和磁盘资源，[渲染层](renderer/README.md)负责页面、草稿和媒体交互，[Windows 宿主](desktop-windows/README.md)与 [macOS 模块](desktop-macos/README.md)负责原生桌面集成。

## 任务入口

| 改动 | 入口 |
|---|---|
| 登录、换号、网关 | [账户网关与窗口订阅](main/README.md#账户网关与窗口订阅)、[账户编排](renderer/app/workflows/account-lifecycle.ts) |
| 主窗口、精灵、桌面与 Dock | [窗口与几何](main/README.md#窗口与几何)、[桌面承载与恢复](main/README.md#桌面承载与恢复)、[Dock](main/README.md#dock-与应用目录) |
| 对话、语音、生活、伙伴资料与创作 | [渲染层任务入口](renderer/README.md#分层与目录) |
| Runner 启停与设置 | [Runner 生命周期](main/README.md#runner-生命周期)、[配置镜像](main/README.md#配置镜像) |
| Windows 安装与卸载 | [nsis-installer.nsh](scripts/nsis-installer.nsh) |

[IPC 契约](shared/ipc/bridge.ts)装配普通桥与受限背景桥，渲染层统一从 [desktop.ts](renderer/shared/platform/desktop.ts) 接入。改通道时核对 sender、授权范围、实际 preload 产物和消费者。

## 窗口与主题

窗口内存彼此独立。视图、草稿与阅读位置通过账户快照交接，几何与实际显隐通过主进程同步。首帧主题由窗口入口参数提供，随后从账户水合。原生透明、拖拽命中和多屏坐标须在宿主实测。

## 资产与历史缓存

| 副本 | 入口与约束 |
|---|---|
| 资产字节 | [磁盘缓存](main/ipc/asset-disk-cache.ts)按账户隔离，去签名路径作键，资产字节和元数据一起发布。临时网络故障可沿用本地副本，服务端确认删除时清除该副本。删除账户前收敛其在途读写 |
| 会话历史 | [主进程快照](main/ipc/session-history-disk-cache.ts)、[渲染层历史](renderer/features/conversation/session-history-cache.ts)。缓存水位与连接重放游标各自维护，事件无法重放时读取完整基线 |
| 收听与断点 | [播放状态](main/ipc/voice-playback-store.ts)独立持久化。历史失效后保留，删除账户时清理 |
| 桌面背景 | [主进程字节](main/lifecycle/desktop-background-runtime.ts)、[渲染层播放器](renderer/app/windows/desktop/player/engine.ts)分别释放读取和播放资源，换号或退出桌面时清理 |

## 远程网页

[设备授权页](renderer/features/settings/remote/remote-page.tsx)负责扫码、设备授权和撤销。手机浏览器使用 Backend 托管的独立产物。
