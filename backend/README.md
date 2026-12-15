# Backend

## 任务入口

| 任务 | 入口 |
|---|---|
| 对话、语音与历史 | [回合编排](workflows/chat/README.md) · [实时通话](features/realtime_voice/README.md) |
| 生活与记忆 | [事项与经历](features/life/README.md) · [学习与遗忘](features/memory/README.md) · [资讯](features/topics/README.md) |
| 主动陪伴与 Cron | [定时器](entrypoints/scheduler/cron.py) · [周期扫描](workflows/scheduling.py) · [意图](features/companion/intents.py) · [陪伴回合](workflows/automation/companion_turns.py) · [普通任务](workflows/automation/standard_turns.py) |
| 夜间与日记 | [夜间计划](workflows/nightly/nightly_activity.py) · [日记创作](workflows/nightly/journal_nightly.py) · [日记服务](features/journal/journal_service.py) |
| 形象与制作 | [外观](features/appearance/README.md) · [场景](features/scenes/README.md) · [动作](features/action_library/README.md) · [影像](features/visuals/README.md) · [公共媒体](features/media/README.md) |
| 执行与回收 | [持久任务](features/jobs/README.md) · [正式资产](features/assets/README.md) |
| 账户与连接 | [激活](entrypoints/http/routes/user.py) · [网关](entrypoints/http/routes/gateway.py) · [手机授权](features/accounts/remote/README.md) · [资讯凭证](features/configuration/social_accounts.py) |
| 管理与模型 | [管理路由](entrypoints/http/routes/admin.py) · [管理页](static/admin.html) · [模型任务](infrastructure/ai/tasks.py) · [供应商能力](infrastructure/ai/providers/base.py) |

## 事务与恢复

- 各领域持有 ORM 和任务详情，共用 [JobRecord](infrastructure/job_models.py)。跨域读取返回 DTO 或冻结快照，工作流协调各领域的事务写入。
- [路由](entrypoints/http/routes/)解析前限制[请求体](entrypoints/http/body_limit.py)和[认证频率](entrypoints/http/auth_rate_limit.py)。登录后的[业务配额](entrypoints/http/rate_limit.py)按账户与操作计算，跨资源共享。鉴权与处理共用[数据库会话](infrastructure/database.py)，在事务内加载关系，等待用户锁、模型或传输前结束只读事务。
- [装配](bootstrap/registrations.py)注册供应商、工具和事件。后台任务向[监督器](runtime/task_supervisor.py)登记所有者，按[生命周期](bootstrap/runtime_lifecycle.py)恢复。同一扫描、账户和工作键同时只运行一次。
- [持久事件](runtime/events/loop.py)在业务完成后确认，重投须幂等。数据库恢复后补写网关确认，失败和死信按 `event_id` 排查。
- [账户维护](workflows/maintenance/user.py)阻止新操作并等待任务结束。新增文件位置须纳入[账户删除](workflows/maintenance/admin_operations.py)流程，清理失败保留账户供重试。

## 部署与排障

### Docker Compose 部署

在 `backend/` 下复制 [config.toml.example](config.toml.example) 和 [.env.example](.env.example)，去掉 `.example` 后缀。前者填写服务密钥及管理员凭据，后者填写 PostgreSQL 账户、密码与库名，按需设置构建镜像源和代理。运行 `docker compose up -d`，在 `/admin/` 登记供应商、配置模型并创建账户。

| 操作 | 在 `backend/` 执行 |
|---|---|
| 更新代码或依赖 | `docker compose up -d --build backend` |
| 更新容器环境 | `docker compose up -d --force-recreate backend` |
| 同步更新小红书服务 | `docker compose up -d --build backend xiaohongshu-mcp` |
| 查看日志 | `docker compose logs backend` |

镜像已含手机页和管理页所需资源。源码运行前在仓库根目录执行 `pnpm --dir remote build`。

### 配置与迁移

- [启动配置](infrastructure/config.py)优先级为环境变量 > `.env` > `config.toml` > 示例值。示例密钥或密码会阻止启动。[运营参数](features/configuration/system_settings.py)提交后生效，重启时从数据库加载并覆盖对应配置。
- [Compose](docker-compose.yml) 默认将数据库与资产分存于 `postgres_data` 卷和 `backend/data`。更新前待任务结束，停旧实例并备份两者。新实例[启动](bootstrap/lifecycle.py)时独占数据目录并执行 `alembic upgrade head`。修改 `.env` 不会更改已有卷的数据库凭据。
- 同地址换库可能复用账户和会话 ID。重新激活前从托盘「切换账户 → 移除账户」清除旧数据，手机清除站点数据后重新扫码。

### 端口与对外访问

- 默认 HTTP/WS 端口 `10620`，PostgreSQL 端口 `15432`。`public_base_url` 须让激活设备、手机及拉取附件的供应商可达。[手机配对](features/accounts/remote/security.py)要求非回环 HTTP(S) 地址且不含路径、参数或片段。
- 反向代理透传 WS 升级与 Origin，用真实来源覆盖 `X-Forwarded-For`。`FORWARDED_ALLOW_IPS` 只列受信代理。对外检查 `/health` 返回 200，`/openapi.json`、`/docs`、`/redoc` 和 `/docs/oauth2-redirect` 返回 404。
- 宿主机代理用 `http://host.docker.internal:<端口>`，须监听网桥可达地址。[`NO_PROXY`](infrastructure/network.py) 的 CIDR 只匹配 URL 中的 IP，短名称须显式列出，包括 `xiaohongshu-mcp`。

### 透明素材模型

全身与衣柜制作需将[抠像模型](infrastructure/video_processing/matting.py)放在 `<data_dir>/models/<matting_model>.onnx`。面部、姿态权重已内置，源码运行可从 [Dockerfile](Dockerfile) 的 `review-models` 阶段导出到同一目录。[本机推理](infrastructure/video_processing/inference.py)优先读取本地同名文件，按需加载 ONNX Runtime 并关闭遥测。

### 供应商与资讯

- [本地模型](infrastructure/ai/providers/local/)登记容器可直达的地址、模型和上下文窗口。RDNA3 及以上架构运行 [ComfyUI Qwen 图像模型](infrastructure/ai/providers/local/image.py)时保留 `COMFYUI_ENABLE_MIOPEN=1` 防止卷积崩溃，`MIOPEN_FIND_MODE=FAST` 可缩短首次搜索。按[视频适配器](infrastructure/ai/providers/local/video.py)核对节点与权重，用目标参考数量、尺寸和时长实测资源占用。
- [本地决策服务](infrastructure/ai/decision.py)只在「系统参数 → 能力运行参数」设置 HTTP(S) 地址和可选 Bearer 密钥。清空地址停用。若有旧密钥，更换服务或重新启用时须重填或明确清除。
- 个人在「设置 → 资讯来源」管理[平台登录](infrastructure/web/social_platforms.py)，后台选择夜间采集模式。[小红书服务](infrastructure/web/xiaohongshu_service/README.md)随 Compose 启动。

### 日志定位

HTTP 500 按 `X-Request-ID` 或 `request_id` 查 `http.unhandled_error` 的 `operation`、`cause_type` 和 `cause_source`。模型终态、耗时和用量查 `LLM usage`，决策请求查 `Decision`。核对完整请求时临时开启 LLM 调试和 DEBUG 日志，留存前脱敏。

## 提示词定位

| 任务 | 文本与装配 |
|---|---|
| 对话与声音 | [聊天](workflows/chat/prompts.py) · [会话](features/conversation/prompts.py) · [朗读](infrastructure/ai/speech_guidance.py) · [声音设计](workflows/voice_design.py) |
| 陪伴与夜间 | [陪伴](features/companion/prompts.py) · [生活语义](features/life/prompts.py) · [生活判断](workflows/life_decisions.py) · [夜间](workflows/nightly/prompts.py) · [资讯](workflows/nightly/topic_prompts.py) |
| 形象与制作 | [外观](features/appearance/prompts.py) · [场景](features/scenes/prompts.py) · [媒体](features/media/prompts.py) · [动作](features/action_library/prompts.py) · [影像](features/visuals/prompts.py) |
| 记忆与工具 | [记忆](features/memory/prompts.py) · [工具](runtime/tools/prompts.py) |
| 调用排障 | [结构化输出与修复](infrastructure/ai/prompt_engineer.py) · [终态校验](infrastructure/ai/response_validation.py) · [错误分类](infrastructure/ai/error_classifier.py) · [回退](infrastructure/ai/llm_fallback.py) · [HTTP 等待](infrastructure/ai/providers/http.py) |
