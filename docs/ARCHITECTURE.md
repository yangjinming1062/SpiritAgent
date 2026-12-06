# 系统架构

## 运行拓扑

```mermaid
flowchart LR
    subgraph Desktop[Windows / macOS]
        Client[Client 主进程] <-->|preload IPC| Renderer[渲染窗口]
        Client <-->|本地 IPC 与启动 token| Runner[Runner]
        Client --> Host[原生桌面宿主]
    end
    subgraph Cloud[Linux Docker]
        Backend[Backend] --> DB[(PostgreSQL / pgvector)]
        Backend --> Assets[资产文件]
        Backend --> XHS[小红书采集服务]
    end
    Client <-->|HTTP / WS| Backend
    Remote[手机浏览器 Remote] <-->|同源 HTTP / WS| Backend
    Backend <--> Providers[模型与媒体供应商]
```

| 模块 | 职责与边界 | 维护入口 |
|---|---|---|
| Backend | 拥有账户与伙伴数据，决定生活、对话、制作和调度，调用供应商并持久化结果 | [Backend](../backend/README.md) |
| Client | 主进程持有桌面身份，管理窗口、连接、Runner 和缓存。渲染层投影业务状态，呈现由当前可见宿主负责 | [Client](../client/README.md) · [主进程](../client/main/README.md) |
| Remote | 以独立设备身份读取和操作账户内容，云端请求直接到 Backend | [Remote](../remote/README.md) |
| Runner | 提供真实可执行的本机能力，按设备保存调用结果 | [Runner](../runner/README.md) |
| Installer | 负责首装与修复。安装后由 Client 启动并管理 Runner | [Installer](../installer/README.md) |

## 依赖方向

Backend 是模块化单体。[bootstrap](../backend/bootstrap/) 装配入口、端口与生命周期。业务层按下表分工，架构门禁见 [检查脚本](../scripts/check_services_architecture.py)。

| 层 | 职责 |
|---|---|
| [`entrypoints`](../backend/entrypoints/) | HTTP、WS、调度和内置工具入口，接收、鉴权和转发 |
| [`workflows`](../backend/workflows/) | 对话、生活、夜间与维护等跨业务协调 |
| [`features`](../backend/features/) | 拥有领域数据、规则和公开操作。同级通过公开查询、操作或事件协作，双向协调由 workflow 或装配端口承接 |
| [`runtime`](../backend/runtime/) | 管理会话、任务、连接、事件与工具注册等运行机制 |
| [`infrastructure`](../backend/infrastructure/) | 提供数据库、网络、供应商和文件处理，供上层调用 |

Client 与 Remote 独立构建，经根目录 [`shared/`](../shared/) 复用生成契约、HTTP 和连接恢复核心。共享代码可在浏览器运行，Electron、原生桌面接入和 IPC 由 Client 持有。Runner 的开发与安装入口共用同一个 Python 包。[Runner 装配入口](../runner/spirit_agent_runner/bootstrap.py)

## 状态权威与副本

| 状态 | 权威与副本 |
|---|---|
| 账户、角色、会话、记忆、日记、偏好 | Backend 数据库。两端提交编辑、维护本地视图与设备阅读位置。派生检索索引可重建 |
| 生活状态、事项、步骤和经历 | 生活领域及相关业务结果。浏览和播放只消费已记录的事实 |
| 素材、成品、制作任务 | 素材定义、冻结输入和工作项候选各有归属，作品 ID 指向当前成品。远端尝试沿供应商句柄核对，本地取消只能确认本地状态 |
| 当前呈现 | Backend 保存正式指令及实际播放回执。Client 持有窗口、坐标、宿主和缓存。确认显示依赖播放器反馈 |
| 在途回合、连接、调度与通知 | 进程运行态持有回合、工具等待和连接重放。请求账本、调度意图、任务执行记录和 outbox 持久化，支持回源与恢复 |
| 本机能力与调用 | Runner 装配能力并记录执行，Client 同步清单，Backend 按设备能力派发 |

[数据库手册](DATABASE.md) · [协议手册](PROTOCOL.md) · [生成调用链](PIPELINE.md)

## 跨模块数据流

| 场景 | 路径 |
|---|---|
| 对话与实时通话 | HTTP 受理业务，网关 WS 交付聊天流和设备指令。通话使用独立媒体 WS，Backend 拥有通话生命周期，两端采集与播放 |
| 生活与呈现 | 生活领域记录选择、行动和成果，呈现工作流据此选择画面。显示回执仅确认实际呈现 |
| 本机工具 | Backend 派发 → Client 中转 → Runner 执行，结果沿原路径确认 |
| 调度与通知 | 调度推进和执行登记同事务保存，持久派发器认领并续租工作，业务模块拥有权限和发布。业务通知与状态同事务写入 outbox，数据库通知唤醒消费者。聊天实时流由会话 emitter 交付 |

## 信任边界与安全

- Backend 校验账户、设备、资源归属及业务权限，持有供应商与资讯凭据。Client 主进程持有桌面凭据，Remote 使用设备授权，Runner 只取得执行所需配置。
- 本机工具以当前用户权限运行，文件、截图或结果可能进入云端模型。IPC、资源访问和工具派发分别校验授权，进程拆分用于职责隔离。 [凭据与权限](PROTOCOL.md#安全与账户维护)

## 部署与运行时边界

- Backend web 使用单副本、单 worker。连接重放、用户锁、回合、工具等待和部分限流依赖进程内状态。扩容需要先解决连接路由、互斥和恢复归属。
- Linux Compose 运行 Backend、PostgreSQL 和容器网络内的小红书采集服务，数据库与资产分别持久化。[Compose](../backend/docker-compose.yml) · [部署手册](../backend/README.md#部署与排障)
- Client、Runner 与 Installer 支持 Windows 和 macOS。安装载荷包含桌面包、Runner wheel 和安装脚本，Python 环境与依赖准备需要联网。

```mermaid
flowchart LR
    Contracts[HTTP / RPC / 事件 / Runner 契约] --> Generator[协议生成器]
    Generator --> Shared[shared/api.generated.ts]
    Shared --> Client[桌面包]
    Shared --> Remote[Remote 构建]
    Remote --> Backend[Backend 镜像]
    Client --> Installer[安装器]
    Runner[Runner wheel] --> Installer
```

同一发布提交构建 Backend、Client、Remote 与 Runner。数据库结构与存量数据随发布经 Alembic 迁移。 [协议生成器](../scripts/generate_protocol.py) · [发布流程](../scripts/README.md)
