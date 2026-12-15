# 按任务查文档

修改前读 [RULES.md](RULES.md)。初次了解项目先看[产品设计](docs/DESIGN.md)和[系统架构](docs/ARCHITECTURE.md)。沿生产、消费与恢复路径核对改动。

| 任务 | 契约与实现 |
|---|---|
| 生活、事项与日记 | [生活与调度](docs/PROTOCOL.md#生活与调度) · [生活](backend/features/life/README.md) · [渲染](client/renderer/README.md#会话与生活) · [跨日验收](scripts/README.md#持续生活验收) |
| 主动陪伴、Cron 与夜间 | [调度](docs/PROTOCOL.md#调度) · [后端入口](backend/README.md#任务入口) |
| 会话、气泡、语音与历史 | [交付](docs/PROTOCOL.md#会话与消息) · [断线恢复](docs/PROTOCOL.md#通信与恢复) · [对话编排](backend/workflows/chat/README.md) |
| 实时通话 | [协议](docs/PROTOCOL.md#全双工实时语音通话) · [后端](backend/features/realtime_voice/README.md) · [客户端](client/renderer/features/speech/realtime-call-service.ts) |
| 记忆与资讯 | [作用域](docs/PROTOCOL.md#预设记忆与来源) · [学习与遗忘](backend/features/memory/README.md) · [来源与分享](backend/features/topics/README.md) |
| 引导、人设、声音、衣柜与环境 | [伙伴与资产](docs/PROTOCOL.md#伙伴与资产) · [外观](backend/features/appearance/README.md) · [场景](backend/features/scenes/README.md) |
| 动作、影像制作与播放 | [制作与恢复](docs/PIPELINE.md) · [成品与呈现](docs/PROTOCOL.md#影像成品与呈现) · [动作](backend/features/action_library/README.md) · [影像](backend/features/visuals/README.md) |
| 提示词与供应商输入 | [规范](RULES.md#提示词设计与修改规范) · [装配](backend/README.md#提示词定位) · [排查](docs/PIPELINE.md#提示词排查) |
| 激活、凭据与偏好 | [信任边界](docs/ARCHITECTURE.md#信任边界与安全) · [账户与配置](docs/PROTOCOL.md#安全与账户维护) · [主进程](client/main/README.md) |
| 手机扫码与授权 | [协议](docs/PROTOCOL.md#远程访问) · [Remote](remote/README.md) · [授权服务](backend/features/accounts/remote/README.md) |
| 窗口、主题、拖拽与多屏 | [Client](client/README.md) · [渲染层](client/renderer/README.md) |
| 桌面、Dock 与恢复 | [交接](docs/PROTOCOL.md#桌面呈现与本机启动器) · [Windows](client/desktop-windows/README.md) · [macOS](client/desktop-macos/README.md) · [实机验收](scripts/README.md#桌面实机验收) |
| 本机工具与取消 | [协议](docs/PROTOCOL.md#本机工具) · [Runner](runner/README.md) · [主进程](client/main/README.md#runner-与配置) |
| 部署、管理与数据维护 | [部署边界](docs/ARCHITECTURE.md#部署与运行时边界) · [配置与排障](backend/README.md#部署与排障) · [数据库与迁移](docs/DATABASE.md) |
| 检查、构建、安装与发布 | [Scripts](scripts/README.md) · [Installer](installer/README.md) |
