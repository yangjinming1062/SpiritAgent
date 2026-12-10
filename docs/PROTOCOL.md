# 跨模块协议手册

接口、载荷和枚举查 [生成契约](../shared/api.generated.ts)。行为沿下表追到生产、消费和恢复入口。跨端改动按同一发布更新双方并检查契约漂移。[生成器](../scripts/generate_protocol.py) · [仓库检查](../scripts/README.md)

## 通信与连接身份

| 链路 | 约定 | 定义 |
|---|---|---|
| Client ↔ Backend | 主进程以 Bearer JWT 调用业务 HTTP，另取一次性票据建立网关 WS。渲染层通过已登记操作调用 | [HTTP 路由](../backend/entrypoints/http/routes/) · [Client 网关](../client/main/backend/gateway.ts) |
| Remote ↔ Backend | 同源设备 Cookie，按操作校验 CSRF。网关独立取票 | [网关路由](../backend/entrypoints/http/routes/gateway.py) · [远程访问](#远程访问) |
| Client ↔ Runner | Windows 命名管道或 macOS Unix 套接字，WebSocket 帧加本次启动 token | [主进程桥](../client/main/runner/bridge.ts) · [Runner RPC](../runner/spirit_agent_runner/contracts/rpc.py) |
| 网关与本机控制 | JSON-RPC 请求用 `id` 关联响应，通知无 `id`。实时通话和文件传输有独立通道 | [控制方法](../backend/entrypoints/desktop/contracts.py) · [事件契约](../backend/entrypoints/desktop/event_contracts.py) |

### 序号与恢复

- HTTP 可独立受理操作。已受理回合随原 `request_id` 收尾。断线或响应未知先查回执，显式停止只作用于原请求。进程中断后按已有状态恢复查询，外部副作用须先核对。[提交与回执](../backend/workflows/chat/submissions.py) · [快照](../backend/features/conversation/snapshots.py)
- 重放按当前身份及 `stream_id` / `seq`，各连接独立消费和 ACK。流不可恢复或缺少视图基线时，取 HTTP 快照，再应用快照水位以后的事件。读取期间切流须重取当前基线，ACK 水位止于首条尚未消费的帧之前。快照所含消息按 ID 升序，快照水位只说明该会话覆盖的范围。[服务端缓冲](../backend/runtime/desktop/buffer.py) · [共享连接](../shared/gateway.ts)
- 聊天流由 emitter 交付，业务通知随状态写入 outbox。同账户的资源通知按实际业务作用域处理。聊天、工具调用和播放按各自身份去重。[实时交付](../backend/workflows/chat/emitter.py) · [持久通知](../backend/runtime/events/) · [桌面消费](../client/renderer/app/runtime/gateway-event-router.ts)

## 会话与消息

| 主题 | 跨端约定 | 源码入口 |
|---|---|---|
| 会话与历史 | 陪伴主会话、普通会话和自动化任务各有操作资格。会话预设固定。编辑与撤回按原消息处理历史，派生得到独立会话。按消息 ID 合并，草稿保留。停止或删除历史后仍须核对已发出的外部操作 | [会话路由](../backend/entrypoints/http/routes/sessions.py) · [预设](../backend/runtime/presets.py) · [历史操作](../backend/workflows/chat/operations.py) |
| 结构化回复与终端交付 | 陪伴台词、书面内容和媒体按服务端气泡交付。工具过程留在调用链，完成帧负责对账。沉默与延后是独立终态。没有空助手消息。心情和播放指令走独立事件 | [气泡定义](../backend/features/conversation/replies.py) · [交付](../backend/workflows/chat/reply_delivery.py) · [回合状态](../backend/workflows/chat/outcome.py) |
| 语音保存与重试 | 用户录音按会话授权，重试复用原件。语音失败保留台词。单泡恢复绑定原台词、音色与演绎。即时自动播放与历史读取分开，收听与断点由设备保管 | [回复音频](../backend/features/conversation/reply_audio.py) · [桌面播放记录](../client/main/ipc/voice-playback-store.ts) |
| 失败与手动重试 | 交付前可按能力和配置链回退。正文已交付、取消或结果未知时停止回退。最终回复重试沿原输入和已完成工具结果。供应商读写等待遵循有界建连和可取消等待。非幂等提交结果未知时先核对 | [供应商回退](../backend/infrastructure/ai/llm_fallback.py) · [对话编排](../backend/workflows/chat/README.md) · [媒体恢复](PIPELINE.md#供应商选择与失败恢复) |
| Slash 命令 | 命令为独立操作，服务端核对确认与历史互斥。HTTP 与事件可同时到达，按同一操作消费。压缩检查点随历史恢复 | [命令定义](../backend/features/conversation/slash_commands.py) · [历史命令](../backend/workflows/chat/history_commands.py) |

### 全双工实时语音通话

通话按账户互斥，独立 WS 使用单次票据、JSON 控制帧及二进制 PCM。接听判断和客户端设备就绪后才接通。插话递增回合与播放代次，丢弃旧帧，已确认交付的台词随通话保存。用户发言只持久化最终转写。通话正文在通话详情读取。断线、中断或重启沿原通话结算。[路由](../backend/entrypoints/http/routes/realtime_voice.py) · [帧定义](../backend/features/realtime_voice/contracts.py) · [会话](../backend/features/realtime_voice/session.py) · [Client 通话](../client/renderer/features/speech/realtime-call-service.ts)

### 媒体引用、验图与原位交付

消息引用核对账户、会话和目标位置。聊天媒体把签发的媒体 ID、合格候选及实际文件与原请求和稳定槽位关联。迟到作品回原会话，按消息及交付位置恢复，消息删除后停止补建。[会话契约](../backend/features/conversation/schemas.py) · [媒体绑定](../backend/features/conversation/reply_media.py) · [续交](../backend/workflows/chat/media_followup.py)

### 预设记忆与学习作用域

长期记忆按账户和预设隔离，发起会话绑定作用域，自动化使用独立边界。人工编辑按预期版本提交。模型使用授权范围内的原始证据，经过遗忘或失效的资料退出召回。Backend 在模型参数外确定记忆作用域，委派继承来源会话的作用域。 [记忆策略](../backend/features/memory/memory_policy.py) · [预设目录](../backend/runtime/presets.py)

### 主动信息与来源分享

来源按账户授权采集，保留原文时间、链接与实际取得的内容。分享记录与消息一起提交，反馈绑定本人已分享来源，独立于用户发言。资格按原批次窗口和凭证修订核对。恢复沿原检查点，凭证留在授权边界。[采集业务](../backend/features/topics/README.md) · [来源账户路由](../backend/entrypoints/http/routes/social_accounts.py) · [对话装配](../backend/workflows/chat/topic_context.py)

## 伙伴与资产

| 主题 | 跨端约定 | 源码入口 |
|---|---|---|
| 引导与人物设定 | 以已保存的人设、素材确认和阶段状态接续。完成按同一账户条件结算并关联首次问候意图。跨端编辑保留起始值，冲突保留草稿并回源 | [引导](../backend/entrypoints/http/routes/onboarding.py) · [人物设定](../backend/entrypoints/http/routes/companion.py) · [外观 schema](../backend/features/appearance/schemas.py) |
| 头像、全身与声音 | 确认头像作为视觉身份依据。全身确认、后台透明准备、候选复核各有状态。声音试听绑定账户、输入和候选版本，确认才生效 | [外观](../backend/features/appearance/README.md) · [音色路由](../backend/entrypoints/http/routes/voices.py) · [音色操作](../backend/features/media/voice_operations.py) |
| 当前穿着与着装感知 | 造型库手动换装、伙伴自主换装及人物壁纸联动更新同一份账户穿着。陪伴回复在每次生成前读取造型名称和描述，包括工具续轮、通话和离线留言。日常活动、夜间规划与桌面互动也依据当前穿着选择合适的动作 | [造型状态](../backend/features/visuals/wardrobe.py) · [陪伴提示词](../backend/workflows/chat/system_prompt.py) |
| 资产访问与缓存 | 正式资源核对归属，凭据与内容身份分离。缓存按后端及账户隔离。文件由活引用保护，删除先处理业务绑定及回收登记，再清理文件 | [媒体路由](../backend/entrypoints/http/routes/media.py) · [资产领域](../backend/features/assets/README.md) · [数据库手册](DATABASE.md#删除与恢复) |

### 场景任务与原位换图

环境草稿的绘图说明、参考图与待上传状态随服务端标识跨端接续。重生成沿原任务处理候选或未知结果，合格后原位换图。期间保留旧成品，冻结呈现保留实际使用的版本。[场景路由](../backend/entrypoints/http/routes/companion_scenes.py) · [场景模块](../backend/features/scenes/README.md)

### 场景素材与自主添置

生活、聊天和夜间共用账户归属、执行资格和任务恢复边界。造型与环境制作、入库、采用及显示各自生效。两端和备片读取账户当前穿着，窗口可先显示静态造型，画面事实由首帧回执确认。删除造型同步移除依赖它的影像成品及相关壁纸选择。[生活能力](../backend/workflows/life_capabilities.py)

### 视频排队与结果核对

制作任务与供应商尝试分开。进度从原尝试读取，已取得远端任务 ID 的提交由系统自动续查。缺少 ID 且无法确认是否接单时，任务进入终态，聊天气泡按失败原因码显示本地语言。供应商确认原任务已无法查询时结束本次制作。未提交取消可离队，已受理任务取消后按远端终态收尾，正常交付继续等待成品地址。[队列契约](../backend/features/media/video_queue/contracts.py)

### 生活状态与生活事件

| 环节 | 跨端约定 | 源码入口 |
|---|---|---|
| 生活与事实 | 生活状态供对话、夜间、日记和呈现共同读取。叙事、计划、虚拟日常与实际成果保存各自事实属性。真实成果由相应业务结算 | [上下文](../backend/features/life/context.py) · [事件工作流](../backend/workflows/life_events.py) |
| 事项与执行 | 用户暂停须经用户明确恢复。未受理步骤服从当前状态和授权。已受理步骤沿原身份核对，未知结果保留待解决。结项以实际成果为据 | [事项操作](../backend/features/life/use_cases.py) · [执行流程](../backend/workflows/life_execution.py) · [结算](../backend/features/life/settlement.py) |
| 私下经历与公开近况 | 私下内容须明确选出可分享部分。近况的影像附件独立引用当时交付的文件。浏览同源轨迹，仅展示合格的公开内容。更新通知触发两端回源 | [近况 API](../backend/entrypoints/http/routes/companion_life.py) · [轨迹](../backend/features/life/trajectory.py) · [媒体续交](../backend/workflows/life_media.py) |

### 影像成品与模式隔离

| 对象 | 跨端约定 | 源码入口 |
|---|---|---|
| 成品与任务 | 透明主体、环境媒体和完整场景有各自使用资格。每个作品 ID 发布一份成品。制作冻结输入及预期修订，失败、暂停和取消期间使用已发布成品。采纳事务切换成品并登记回收，按正式引用清理旧文件 | [影像路由](../backend/entrypoints/http/routes/companion_visuals.py) · [发布](../backend/features/visuals/publication.py) · [制作入口](PIPELINE.md#组合影像制作) |
| 创作参考 | 完整场景制作可同时提供描述和一份参考素材，也可只提供其中一项。图片使用参考图，视频在当前模型支持时还可使用参考视频。整理草稿记录账户内的素材句柄，受理时确认原件并随工作项冻结。作品保留已采用的参考，供重做使用 | [参考素材](../backend/features/visuals/studio_reference.py) · [制作受理](../backend/workflows/visuals_companion.py) |
| 成品资料 | 标题和短描述以实际成品的活动或状态为中心，有画面依据时可包含可辨认的地点和时段。穿搭和布景从当前成品读取，用户填写的标题随作品保留。修订标识供程序核对制作和播放 | [影像 schema](../backend/features/visuals/schemas.py) · [成品查询](../backend/features/visuals/queries.py) |
| 后台恢复 | 两端展示自动修正、供应商续查和等待条件恢复的状态。用户可以暂停、继续自己暂停的任务或取消制作。自动恢复沿原任务接续，审核全部通过后入库 | [影像 schema](../backend/features/visuals/schemas.py) · [制作完成与恢复](../backend/features/visuals/generation.py) |
| 摆放与呈现 | 窗口精灵使用透明主体或静态形象，桌面与生活区可使用完整场景或环境。正式播放绑定账户、成品修订、宿主和呈现代次，以实际开播回执确认。替换使旧播放失效，默认壁纸依据作品 ID 读取当前成品。有效成品封面可作为视频加载失败时的静态画面 | [呈现运行态](../backend/runtime/presentation.py) · [客户端消费](../client/renderer/app/workflows/visual-presentation.ts) · [静态呈现](../backend/features/visuals/static_presentation.py) |

桌面待机中的图片静止显示，视频循环播放。设置人物壁纸同时采用作品的造型，之后换装与人物壁纸失配时清除该选择。已有默认壁纸时，单独点播的视频播放一遍，临时展示的图片在首帧确认后停留五秒。「播放一次」指令保存本次播放意图。进行中的生活活动可使用匹配画面，安睡和起身依照实际显示的素材接续。演出结束或桌面恢复后按当前活动和壁纸重新选择。影像库按实际显示的首帧更新“当前呈现”。

### 媒体检查与发布

文件、身份、用途和画质按任务需要独立校验。支持人工采纳的业务保留原检查判断和版本限制。影像制作候选由后台复查和修正。原件收藏和自动呈现资格分别结算。分槽制作保留各自结果。[检查契约](../backend/features/media/review_contracts.py) · [人工采纳](../backend/features/media/manual_reviews.py)

### 日记

日记由夜间工作流按账户本地日决定是否创作，使用当日交流和可披露的真实资料，虚拟情景保留其属性。正文只读，索引可重建。沉淀日记、生活记录和通知由原业务结算。打开正文后按实际可读状态确认已读，结果随账户同步。[夜间写作](../backend/workflows/nightly/journal_nightly.py) · [日记路由](../backend/entrypoints/http/routes/companion_journal.py)

## 动作素材与影像播放

动作定义与成品独立。制作采用已入库动作，保存冻结版本。动作重评核对定义修订。播放按实际成品、宿主和播放身份确认。[动作路由](../backend/entrypoints/http/routes/companion_actions.py) · [动作评审](../backend/workflows/companion_actions.py) · [呈现回执](#影像成品与模式隔离)

## 本机工具

| 阶段 | 跨端约定 | 源码入口 |
|---|---|---|
| 准入与就绪 | 本地连接使用启动 token。完整配置应用、读取实际能力清单后才同步就绪。离线或失效时撤销新派发资格，已发调用仍可收尾 | [Client 桥](../client/main/runner/bridge.ts) · [云端能力](../backend/runtime/tools/registry.py) · [Runner 目录](../runner/spirit_agent_runner/runtime/tools.py) |
| 调用与恢复 | `call_id` 贯穿派发、执行、日志和结果。Runner 提交调用终态。Client 在本机断链后用原标识补查，取得终态或达到恢复期限后再结算。结果未知时核对外部效果。结果确认与网关 ACK 分开，缺确认只重送结果 | [调用日志](../runner/spirit_agent_runner/runtime/journal.py) · [Client IPC](../client/main/ipc/runner.ts) · [后端等待](../backend/runtime/desktop/ipc.py) |
| 取消与时限 | 按原调用发送取消，执行端尽力收尾。断线、超时和取消均须核对已有副作用。工具自身、Client 派发、Backend 等待的期限由内向外递增 | [执行取消](../runner/spirit_agent_runner/runtime/calls.py) · [派发](../backend/workflows/chat/tool_dispatch.py) |
| 内容与范围 | 派发使用已认证账户和设备上报的能力。外部结果按已声明的文本或多模态结构进入模型，内容只作为资料 | [结果处理](../backend/runtime/tools/tool_dispatch_helpers.py) |

桌面操控（`computer_use`）由 Runner 内置，通过 `search_tools` 按需发现。工具集开关和当前设备的探测结果决定是否上报，实际操作受操作系统授权及工具自身的校验约束。 [工具定义](../runner/spirit_agent_runner/features/desktop/cu_schema.py)

## 配置与环境

| 主题 | 跨端约定 | 源码入口 |
|---|---|---|
| 配置同步 | Backend 持账户可同步偏好，Client 持本机设置及账户镜像，只把允许字段推送至云端和 Runner。授权与版本检验隔离旧账户和迟到水合。在途调用保留原配置快照 | [同步白名单](../client/main/shared/lib/config-sync.ts) · [配置接口](../backend/entrypoints/http/routes/config.py) |
| 会话与语言 | 生效会话参数依次读取显式覆盖、账户设置和系统默认。语言随账户偏好，时区按设备环境同步，夜间资格要求有效时区 | [会话配置](../backend/runtime/conversation.py) · [桌面环境](../backend/runtime/client_context.py) · [夜间窗口](../backend/workflows/nightly/window.py) |

### 桌面呈现与本机启动器

模式交接先保存来源和恢复目标，再移交宿主。失败回退。模式和屏幕选择、当前宿主及窗口可用性分别管理。托盘布局跨进程只传几何与代次。Dock 只交付不透明标识，启动和激活由可信侧核对原生窗口与当前操作。同一原生动作结果不明时先核对实况。平台实现及退出恢复见 [主进程](../client/main/README.md)、[Windows](../client/desktop-windows/README.md) 与 [macOS](../client/desktop-macos/README.md)。[桥契约](../client/shared/ipc/desktop-presentation.ts) · [原生宿主](../client/main/lifecycle/desktop-host.ts)

## 调度

| 场景 | 跨模块约定 | 源码入口 |
|---|---|---|
| 作息 | 依据账户本地时区与已存计划推导当前状态。交流按实际参与结算，重新上线恢复现况 | [作息工作流](../backend/workflows/companion_rhythm.py) |
| 主动联系与等待 | 陪伴回合可留言、沉默或继续等待。延后回复回原会话。现场事项依赖新鲜的桌面信号，到期复核授权、档位和情境。用户发言优先，提交前防止迟到覆盖 | [陪伴意图](../backend/features/companion/intent_contracts.py) · [主动回合](../backend/workflows/automation/companion_turns.py) |
| Cron | `special` 触发陪伴回合，`standard` 使用独立任务会话。普通任务在推进调度时持久登记该次触发，同一任务串行执行并保留一个后续触发。可能已有外部副作用的中断保留未知结果。云端任务可以离线运行，本机步骤依赖桌面与 Runner | [调度入口](../backend/entrypoints/scheduler/cron.py) · [普通任务](../backend/workflows/automation/standard_turns.py) |
| 夜间 | 按有效时区和目标日认领。新动作受本地窗口约束，已提交工作沿原句柄收尾。写作、反思和联系读取已确认的成果 | [调度](../backend/workflows/nightly/scheduling.py) · [阶段状态](../backend/workflows/nightly/stage_state.py) |

## 远程访问

| 场景 | 跨端约定 | 源码入口 |
|---|---|---|
| 公网地址与扫码 | `/remote/` 同源托管，按 `public_base_url` 校验来源及 Cookie 策略。一次性授权码原子兑换，切换 HTTP/HTTPS 需重新授权。明文 HTTP 传输凭据和内容，且网页录音需要安全上下文 | [远程路由](../backend/entrypoints/http/routes/remote.py) · [设备安全](../backend/features/accounts/remote/security.py) |
| 设备身份与撤权 | 手机设备授权独立于桌面登录，仅访问获准的账户内容。登录切换、撤权与账号失效清理对应视图和连接，已受理工作沿原身份结算 | [授权用例](../backend/features/accounts/remote/use_cases.py) · [HTTP 鉴权](../backend/entrypoints/http/auth.py) |
| 多端同步 | 两端共享会话运行态，各连接独立重放。消息按原标识及投递位置恢复。会话未读与收听按设备，日记已读随账户 | [会话路由](../backend/entrypoints/http/routes/sessions.py) · [Remote](../remote/README.md) · [序号与恢复](#序号与恢复) |

## 安全与账户维护

| 主题 | 边界 | 源码入口 |
|---|---|---|
| 桌面凭据 | 主进程经 Electron safeStorage 保存激活码，JWT 只在内存。登出保留账户缓存，明确移除清除目标凭据和缓存。旧鉴权会话的请求和结果不能串入新账户 | [桌面鉴权](../client/main/ipc/auth.ts) · [账户移除](../client/main/shared/lib/account-removal.ts) |
| 服务端准入 | 认证尝试按入口、来源或已签发凭据限流，客户端遵守 `Retry-After`。身份、作用域和证据由服务端注入，工具资料无授权效力 | [认证限流](../backend/entrypoints/http/auth_rate_limit.py) · [工具注册](../backend/runtime/tools/registry.py) |
| AI 配置与密钥 | 供应商、模型能力与任务链各自定义，调用沿选定配置及输入能力筛选。密钥按供应商归属读取，REST 只返回配置状态。用户级供应商密钥和资讯凭证所在数据库属于凭据边界 | [AI 配置](../backend/infrastructure/ai/config.py) · [任务目录](../backend/infrastructure/ai/tasks.py) · [装配](../backend/bootstrap/registrations.py) |
| 账户删除 | 在独占维护窗口停止账户活动，按管理操作清文件和数据库记录 | [管理操作](../backend/workflows/maintenance/admin_operations.py) · [数据维护](DATABASE.md#删除与恢复) |

## 错误与标识

- HTTP 和 JSON-RPC 交付结构化业务错误，客户端按码处理。只有本站鉴权失败触发登录清理。供应商鉴权、回合忙、取消和未知结果分别处理。[业务错误](../backend/infrastructure/api_errors.py) · [客户端归类](../shared/error-classification.ts)
- 数据库资源 ID 在跨端 JSON 中使用十进制字符串，JavaScript 保留字符串。RPC `id`、事件 `seq`、业务请求、调用和播放身份只在各自作用域关联与去重。供应商任务句柄通过原提交关联。[资源 ID](../backend/infrastructure/api_ids.py) · [生成契约](../shared/api.generated.ts)
