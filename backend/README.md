# Backend

负责云端业务、模型与媒体供应商、调度和持久化。

## 任务入口

| 修改任务 | 入口 |
|---|---|
| 对话、附件与语音 | [对话编排](workflows/chat/README.md)、[实时通话](features/realtime_voice/README.md) |
| 伙伴持续生活与记忆 | [生活](features/life/README.md)、[记忆](features/memory/README.md) |
| 主动陪伴、Cron 与日记创作 | [业务调度](#业务调度) |
| 社交采集、可引用原文与反馈 | [话题](features/topics/README.md)、[凭证管理](features/configuration/social_accounts.py) |
| 身份、衣柜、环境 | [外观](features/appearance/README.md)、[场景](features/scenes/README.md) |
| 动作、影像和制作 | [动作](features/action_library/README.md)、[影像](features/visuals/README.md)、[媒体](features/media/README.md) |
| 激活、账户与远程访问 | [用户路由](entrypoints/http/routes/user.py)、[连接网关](entrypoints/http/routes/gateway.py)、[远程网页](#远程网页) |
| 任务执行与文件管理 | [持久任务](features/jobs/README.md)、[正式资产](features/assets/README.md) |
| 管理后台、配置与供应商 | [管理路由](entrypoints/http/routes/admin.py)、[管理页](static/admin.html)、[系统配置](features/configuration/system_settings.py)、[模型任务目录](infrastructure/ai/tasks.py) |

## 模块依赖边界

- ORM 归所属领域。跨域读取返回 DTO 或冻结快照，跨域写入由工作流组合领域事务。共享 [JobRecord](infrastructure/job_models.py) 不转移业务详情的所有权。见[分层检查](../scripts/check_services_architecture.py)。
- [HTTP 路由](entrypoints/http/routes/__init__.py) 负责解析、鉴权和错误转换。解析前执行[请求体限制](entrypoints/http/body_limit.py)和[认证限流](entrypoints/http/auth_rate_limit.py)。登录后按账户与操作计算[业务配额](entrypoints/http/rate_limit.py)，不同资源 ID 共用额度，超额时返回等待秒数。
- [装配入口](bootstrap/registrations.py) 注册供应商、工具和事件。[生命周期](bootstrap/lifecycle.py) 管理独占锁与启停，[运行时装配](bootstrap/runtime_lifecycle.py) 负责恢复。后台任务向[监督器](runtime/task_supervisor.py)登记所有者，按领域持久状态恢复。

## 配置与迁移

- [启动配置](infrastructure/config.py) 依次取环境变量、`backend/.env`、`config.toml` 和[示例默认值](config.toml.example)。[运营参数](features/configuration/system_settings.py) 提交后生效。
- 启动时执行 `alembic upgrade head`，见[迁移修订](alembic/versions/)。空库由管理员登记供应商并创建账户。
- 同地址换库可能复用账户和会话 ID。重新激活前，从桌面托盘「切换账户 → 移除账户」清除旧账户数据。手机清除站点数据后重新扫码。

## 数据与运行可靠性

- 鉴权与请求处理共用[数据库会话](infrastructure/database.py)。在事务内加载关系，等待用户锁、模型或文件传输前结束只读事务。
- [删除账户](workflows/maintenance/admin_operations.py)时，[维护上下文](workflows/maintenance/user.py)拦截新操作并收敛任务。新增文件位置须纳入清理，失败保留账户供重试。
- [事件回路](runtime/events/loop.py)在数据库恢复后补写网关确认。业务完成后才确认持久事件，重投须幂等。按 `event_id` 查失败与死信。另见[事件回收](runtime/events/outbox_gc.py)和[回合所有权](runtime/chat_accounts.py)。

## 业务调度

| 修改任务 | 入口 |
|---|---|
| 周期扫描、单飞与维护作用域 | [Cron](entrypoints/scheduler/cron.py)、[扫描装配](workflows/scheduling.py)、[账户维护租约](runtime/user_maintenance.py) |
| 主动意图、陪伴回合及普通自动化 | [意图](features/companion/intents.py)、[陪伴执行](workflows/automation/companion_turns.py)、[自动化执行](workflows/automation/standard_turns.py) |
| 夜间规划与日记 | [夜间编排](workflows/nightly/nightly_activity.py)、[日记创作](workflows/nightly/journal_nightly.py)、[日记服务](features/journal/journal_service.py) |

## 远程网页

[远程路由](entrypoints/http/routes/remote.py) 受理扫码和设备会话，[远程授权](features/accounts/remote/README.md) 管理兑换、撤权和连接收尾。源码运行前在仓库根目录执行 `pnpm --dir remote build`，生成手机页和管理台的 HTTP 资源。

## 供应商与网络错误

| 修改任务 | 入口 |
|---|---|
| 能力声明和终态校验 | [供应商能力](infrastructure/ai/providers/base.py)、[响应校验](infrastructure/ai/response_validation.py) |
| 模型回退、错误分类和 HTTP 等待 | [回退](infrastructure/ai/llm_fallback.py)、[错误分类](infrastructure/ai/error_classifier.py)、[供应商 HTTP](infrastructure/ai/providers/http.py) |
| 连接与下载代理 | [网络配置](infrastructure/network.py) |

`NO_PROXY` 的 CIDR 只匹配 URL 中的 IP，内部服务短名称须显式包含。

## 部署与排障

### Docker Compose 部署

在 `backend` 下复制 [config.toml.example](config.toml.example) 和 [.env.example](.env.example) 并去掉 `.example` 后缀。分别填写服务密钥及管理员凭据、PostgreSQL 账户密码及库名，然后执行 `docker compose up -d`。

| 操作 | 命令或配置 |
|---|---|
| 更新代码或依赖 | `docker compose up -d --build backend` |
| 更新容器环境 | `docker compose up -d --force-recreate backend` |
| 更新小红书服务 | `docker compose up -d --build backend xiaohongshu-mcp` |
| 查看后端启动与运行日志 | `docker compose logs backend` |
| 配置宿主机代理 | `http://host.docker.internal:<端口>`，代理须监听 Docker 网桥可达地址 |
| 配置镜像构建用 Debian 源 | `BACKEND_BUILD_DEBIAN_MIRROR` 填写包含 Debian 及安全更新源的镜像地址，省略 `/debian` |

[Compose](docker-compose.yml) 提供 PostgreSQL 16/pgvector，默认将 `backend/data` 挂载为数据目录。已有数据库卷沿用初始化时的账号密码，修改 `.env` 时同步修改实际数据库凭据。部署前收敛在途任务并备份，切换时先停止旧 Backend，仍有旧 `spiritagent-updater` 容器时将其移除。镜像内置手机与管理页面产物。

### 端口与对外访问

- 默认宿主 HTTP/WS 为 `10620`，PostgreSQL 为 `15432`。管理端在 `/admin/`。将 `public_base_url` 配成激活设备、手机和需要拉取附件的供应商可达的地址。
- 反向代理透传 WS 升级和 Origin，覆盖客户端传入的 `X-Forwarded-For` 并设置真实来源。Backend 的 `FORWARDED_ALLOW_IPS` 只包含实际受信的代理。
- 从对外入口检查 `/health` 返回 200，`/openapi.json`、`/docs`、`/redoc` 和 `/docs/oauth2-redirect` 返回 404。

### 透明素材模型

全身与衣柜制作需要在数据目录的 `models/` 下配置[抠像模型](infrastructure/video_processing/matting.py)。镜像内置面部和姿态权重，源码运行可从 [Dockerfile](Dockerfile) 的 `review-models` 阶段导出到同一目录。[本机推理](infrastructure/video_processing/inference.py)优先使用本地同名文件，按需加载 ONNX Runtime 并关闭其遥测。

### 免费社交资讯来源

个人登录由客户端「设置 → 资讯来源」管理，可用方式见[平台注册表](infrastructure/web/social_platforms.py)。管理后台选择夜间采集模式。小红书随 Compose 启动，`NO_PROXY` 须包含服务短名称 `xiaohongshu-mcp`。构建和扫码排障见[小红书采集服务](infrastructure/web/xiaohongshu_service/README.md)。

### 本地供应商

- 在管理后台登记 Backend 容器直达的实际地址、部署模型和窗口。可用操作与参数见 [local 适配器](infrastructure/ai/providers/local/)。
- 在 RDNA3 及更新架构的 ComfyUI 上部署 Qwen 图像模型时，保留 `COMFYUI_ENABLE_MIOPEN=1`，避免已知卷积崩溃。`MIOPEN_FIND_MODE=FAST` 缩短新分辨率首次搜索。部署视频模型按 [ComfyUI 视频适配器](infrastructure/ai/providers/local/video.py) 核对节点和配套权重，用目标参考数量、尺寸和时长测量资源占用。
- 在「系统参数 → 能力运行参数 → 本地决策服务」填写专用 HTTP(S) 地址与服务的 Bearer 密钥。更换目标或重新启用时，提供目标密钥或明确清除旧值。清空地址并保存可停用。排障看 `Decision` 日志及[决策客户端](infrastructure/ai/decision.py)。

### LLM 调试日志

按 `LLM usage` 查模型调用终态、耗时和用量。核对请求时临时开启 LLM 调试和 DEBUG 日志，留存前脱敏。

HTTP 500 可用 `X-Request-ID` 或 `request_id` 查 `http.unhandled_error`，由 `operation`、`cause_type` 和 `cause_source` 定位路由和异常。

## 提示词定位

修改文本后沿对应装配核对实际发送请求及消费结果。结构化请求的通用回退见 [prompt_engineer.py](infrastructure/ai/prompt_engineer.py)，持久提示词作为审计快照。

| 领域 | 文本与装配入口 |
|---|---|
| 对话、会话与朗读 | [聊天](workflows/chat/prompts.py)、[会话](features/conversation/prompts.py)、[朗读](infrastructure/ai/speech_guidance.py)、[声音设计](workflows/voice_design.py) |
| 人格、生活与夜间 | [陪伴](features/companion/prompts.py)、[生活](features/life/prompts.py)、[夜间](workflows/nightly/prompts.py)、[资讯](workflows/nightly/topic_prompts.py) |
| 形象与媒体 | [外观](features/appearance/prompts.py)、[场景](features/scenes/prompts.py)、[媒体](features/media/prompts.py)、[动作](features/action_library/prompts.py)、[影像](features/visuals/prompts.py) |
| 记忆与工具 | [记忆](features/memory/prompts.py)、[工具](runtime/tools/prompts.py) |
