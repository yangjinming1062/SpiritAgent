# Agent 阅读入口

修改前读 [RULES.md](RULES.md)。初次了解项目读 [产品设计](docs/DESIGN.md) 与 [架构](docs/ARCHITECTURE.md)。按任务定位入口，沿生产、消费和恢复链核对改动及验收依据。

| 任务 | 阅读入口 |
|---|---|
| 产品定位、体验与生活验收 | [设计目标](docs/DESIGN.md#设计目标) · [持续生活验收](scripts/README.md#持续生活验收) |
| 状态、事项、经历与日记 | [生活契约](docs/PROTOCOL.md#生活状态与生活事件) · [生活模块](backend/features/life/README.md) · [日记](docs/PROTOCOL.md#日记) · [渲染层](client/renderer/README.md) |
| 对话、气泡、语音与历史恢复 | [会话协议](docs/PROTOCOL.md#会话与消息) · [对话编排](backend/workflows/chat/README.md) · [Client](client/README.md) |
| 全双工实时通话 | [通话协议](docs/PROTOCOL.md#全双工实时语音通话) · [后端通话](backend/features/realtime_voice/README.md) · [客户端通话](client/renderer/features/speech/realtime-call-service.ts) |
| 引导、人物设定、衣柜与声音 | [伙伴与资产](docs/PROTOCOL.md#伙伴与资产) · [身份与参考](docs/PIPELINE.md#身份造型与参考输入) · [外观模块](backend/features/appearance/README.md) |
| 环境创建、重生成与自主添置 | [场景任务](docs/PROTOCOL.md#场景任务与原位换图) · [自主添置](docs/PROTOCOL.md#场景素材与自主添置) · [场景模块](backend/features/scenes/README.md) |
| 动作定义、影像制作与呈现 | [影像协议](docs/PROTOCOL.md#影像成品与模式隔离) · [制作链](docs/PIPELINE.md#组合影像制作) · [动作库](backend/features/action_library/README.md) · [影像模块](backend/features/visuals/README.md) |
| 记忆、编辑与遗忘，学习技能 | [记忆作用域](docs/PROTOCOL.md#预设记忆与学习作用域) · [记忆模块](backend/features/memory/README.md) · [Runner](runner/README.md) |
| 主动陪伴、Cron 与夜间 | [调度协议](docs/PROTOCOL.md#调度) · [Backend](backend/README.md#任务入口) |
| 手机扫码、账户内容与本机能力 | [远程协议](docs/PROTOCOL.md#远程访问) · [Remote](remote/README.md) · [手机授权](backend/features/accounts/remote/README.md) |
| 窗口、拖拽、主题与多屏 | [Client](client/README.md) · [渲染层](client/renderer/README.md) |
| 桌面模式、Dock 与异常恢复 | [呈现与启动器](docs/PROTOCOL.md#桌面呈现与本机启动器) · [主进程](client/main/README.md) · [Windows 宿主](client/desktop-windows/README.md) · [macOS 模块](client/desktop-macos/README.md) · [实机验收](scripts/README.md) |
| 工具、能力同步与取消 | [本机工具协议](docs/PROTOCOL.md#本机工具) · [Runner](runner/README.md) · [Client 主进程](client/main/README.md) |
| 激活、账户、凭据与配置 | [信任边界](docs/ARCHITECTURE.md#信任边界与安全) · [安全与账户](docs/PROTOCOL.md#安全与账户维护) · [Client](client/README.md) |
| 安装、修复与内置技能 | [Installer](installer/README.md) |
| 后端配置、部署、供应商与管理后台 | [部署边界](docs/ARCHITECTURE.md#部署与运行时边界) · [AI 配置](docs/PROTOCOL.md#安全与账户维护) · [Backend](backend/README.md#部署与排障) |
| 数据结构、迁移与清理 | [数据库手册](docs/DATABASE.md) · [ORM 注册](backend/bootstrap/models.py) · [Alembic 修订](backend/alembic/versions/) |
| 提示词与供应商输入 | [提示词规范](RULES.md#提示词设计与修改规范) · [生成链检查](docs/PIPELINE.md#完整提示词链检查入口) · [Backend](backend/README.md#提示词定位) |
| 构建、检查与发布 | [Scripts](scripts/README.md) |
