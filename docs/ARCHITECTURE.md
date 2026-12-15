# 系统架构

## 运行拓扑

```mermaid
flowchart LR
    subgraph Desktop[Windows / macOS]
        UI[渲染窗口] <-->|preload IPC| Client[Client 主进程]
        Client <-->|本地 IPC| Runner[Runner]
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

[Client](../client/README.md) 管理窗口、桌面身份、缓存和 [Runner](../runner/README.md)。[Remote](../remote/README.md) 以独立设备身份直连 [Backend](../backend/README.md)。两端独立构建，复用可在浏览器运行的 [shared](../shared/) 契约、HTTP 和连接恢复逻辑。Electron、IPC 和原生桌面接入归 Client。

## 依赖方向

Backend 是模块化单体。[bootstrap](../backend/bootstrap/) 装配端口和生命周期，[架构检查](../scripts/check_services_architecture.py)约束层间访问。

- [entrypoints](../backend/entrypoints/) 接收 HTTP、WS、调度和工具调用，负责准入与转发。
- [features](../backend/features/) 拥有领域数据和规则。同级经公开操作、查询或事件协作。跨域协调归 [workflows](../backend/workflows/) 或装配端口。
- [runtime](../backend/runtime/) 管理会话、连接、任务、事件和工具注册。[infrastructure](../backend/infrastructure/) 提供数据库、网络、供应商和文件处理。

## 状态归属与恢复

| 状态 | 由谁确认 | 断线或重启后 |
|---|---|---|
| 账户、伙伴、会话、记忆、日记与偏好 | Backend 数据库 | 两端重取视图，保留设备阅读位置。派生索引可重建 |
| 生活、事项、经历和成果 | 生活领域记录进展，执行领域确认结果 | 按步骤和实际成果接续。浏览与播放不推进事项 |
| 制作与呈现 | 业务任务冻结输入、保存候选，作品指向当前成品。可见宿主确认开播 | 沿供应商句柄查结果。按正式指令与回执恢复画面，窗口和坐标归 Client |
| 回合、调度和通知 | 进程持有在途回合、连接重放和工具等待。数据库保存请求账本、调度意图、执行记录和 outbox | 查回执与快照。持久任务由派发器认领、续租。数据库通知唤醒事件消费者 |
| 本机调用 | Runner 探测能力并记录执行结果，Client 同步清单，Backend 按设备派发 | 由 Client 向 Runner 补查并回传结果 |

[跨端协议](PROTOCOL.md) · [媒体制作](PIPELINE.md) · [数据维护](DATABASE.md)

## 信任边界与安全

Backend 校验账户、设备、资源归属和操作权限，保管供应商与资讯凭据。桌面凭据留在主进程，手机独立授权。IPC、资源访问与工具派发分别鉴权。[凭据与权限](PROTOCOL.md#安全与账户维护)

Runner 只接收执行所需配置，以当前用户权限运行。文件、截图和结果可能进入云端模型。

## 部署与运行时边界

- [Compose](../backend/docker-compose.yml) 分别持久化数据库和资产，小红书服务仅在容器网络开放。Backend **单副本、单 worker** 独占[数据目录](../backend/bootstrap/lifecycle.py)。扩容前须解决进程内连接路由、用户锁、回合、工具等待、限流和恢复归属。[部署与排障](../backend/README.md#部署与排障)
- 同一提交生成[共享契约](../shared/api.generated.ts)并构建各端。后端镜像包含 Remote。[Installer](../installer/README.md) 打包桌面端、Runner wheel 和安装脚本，联网准备 Python 环境与依赖。开发和安装共用 [Runner 包](../runner/spirit_agent_runner/bootstrap.py)。[构建与发布](../scripts/README.md#发布)
