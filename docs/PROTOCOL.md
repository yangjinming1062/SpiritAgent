# 跨模块协议

字段、操作与事件见[生成契约](../shared/api.generated.ts)。修改时同步生产端、消费端与[生成器](../scripts/generate_protocol.py)，按[专项检查](../scripts/README.md#专项检查)核对漂移。

## 通信与恢复

业务请求走 HTTP，聊天流与设备指令走[网关 WS](../backend/entrypoints/http/routes/gateway.py)。桌面和手机独立取一次性票据，通话另取票建连，文件另行传输。网关与本机控制使用 JSON-RPC，请求用 `id` 关联响应，通知无 `id`。

| 标识 | 用途 | 恢复规则 |
|---|---|---|
| [资源 ID](../backend/infrastructure/api_ids.py) | 账户、会话、消息等数据库对象 | JSON 用十进制字符串，JavaScript 不转数字。按消息 ID 合并历史，媒体另核对投递位置 |
| [`request_id`](../backend/features/conversation/submissions.py) | 一次聊天提交 | HTTP 可独立受理。断线、重启或响应未知时查[原回执](../backend/entrypoints/http/routes/sessions.py)，不重复执行。显式停止只针对原请求 |
| [`stream_id` 与 `seq`](../backend/runtime/desktop/buffer.py) | 当前身份下的网关事件 | 各连接按已收序号续传。ACK 只确认连续消费的序号，不越过等待快照的帧 |

[共享网关](../shared/gateway.ts)无法重放或视图缺少基线时取 HTTP 会话快照。读取期间切流须重取。快照内消息按 ID 升序，仅可跳过同流、同会话且水位内已覆盖的事件。

- 判定覆盖时，媒体须匹配消息且快照投递位置不早于事件。命令结果须带 `hydrate`。
- 桌面已有基线时，保留同一连接新到的带音频气泡，供即时播放判断。要求重取快照时，[网关](../backend/runtime/desktop/jsonrpc.py)可单独补发保留的工具取消事件。

聊天流由 [emitter](../backend/workflows/chat/emitter.py) 发送。业务通知与状态同事务写入 [outbox](../backend/runtime/events/)，按业务范围刷新。网关 ACK、工具结果确认和实际开播回执各自独立。

HTTP 与 RPC 按[业务错误码](../shared/error-classification.ts)区分本站鉴权、供应商鉴权、忙碌、取消和结果未知。只有本站登录失效触发登录清理。认证按入口、来源或凭据[限流](../backend/entrypoints/http/auth_rate_limit.py)，遇限流遵守 `Retry-After`。

## 安全与账户维护

- **桌面身份**　[主进程](../client/main/backend/session.ts)用 Electron safeStorage 保存激活码，Bearer JWT 只存内存。渲染层仅可调用[获准操作](../client/main/security/api-allowlist.ts)。登出保留缓存，[移除账户](../client/main/ipc/auth.ts)先删凭据，再清缓存。即使缓存清理失败，窗口和 Runner 也须离开被移除的账户。换号后隔离旧请求、事件和迟到结果。
- **资源访问**　正式资产校验归属，缓存按后端与账户隔离，签名与内容标识分开。[媒体路由](../backend/entrypoints/http/routes/media.py)中会话录音须鉴权，临时文件和会话视频的下载链接可公开访问，须保护链接。[删除与恢复](DATABASE.md#删除与恢复)先处理业务绑定、活引用和回收登记。删除账户在独占维护窗口收尾。
- **模型配置**　[任务链](../backend/infrastructure/ai/tasks.py)按配置顺序与输入能力选模型，密钥按供应商归属读取。配置接口只说明密钥是否已设置。存有用户密钥或资讯凭据的数据库须按凭据保护。

### 远程访问

[Remote](../remote/README.md) 由 `/remote/` 同源托管。[配对码](../backend/features/accounts/remote/use_cases.py)仅可原子兑换一次，手机授权独立于桌面登录。按 `public_base_url` 校验 Origin、选择设备 Cookie，按操作校验 CSRF。切换 HTTP 与 HTTPS 后重新授权。HTTP 明文传输凭据与内容，网页录音需要安全上下文。[设备安全](../backend/features/accounts/remote/security.py)

手机可通过[获准的 HTTP 会话](../backend/entrypoints/http/auth.py)调用同账户在线桌面的工具。[手机网关](../backend/entrypoints/desktop/contracts.py)仅支持续传、确认和心跳。换号、撤权或登录失效后清理对应视图与连接，已受理工作按原身份收尾。会话未读、语音收听和断点由设备保管，日记已读随账户同步。

### 偏好与环境

[云端同步](../client/main/shared/lib/config-sync.ts)只传允许字段，发给 Runner 时排除桌面专属配置。Backend 保存账户偏好，Client 保存本机设置与账户镜像。核对身份和修订，防止迟到数据覆盖新编辑。在途调用沿用原配置。会话参数依次取显式覆盖、账户设置、系统默认。语言随账户，时区由设备同步。

## 会话与消息

- **历史**　会话绑定固定预设，陪伴主会话、普通会话与自动化会话分别校验操作资格。[编辑与撤回](../backend/workflows/chat/operations.py)定位原消息，派生建立独立会话。刷新保留草稿。[Slash 命令](../backend/workflows/chat/history_commands.py)独立确认，与历史修改互斥。HTTP 和事件按同一操作去重，压缩检查点随历史恢复。
- **回复**　台词、书面内容和媒体按服务端[气泡](../backend/features/conversation/replies.py)交付。工具过程留在调用链，完成帧用于对账。沉默与延后分别结算，不写空助手消息。心情和播放指令独立交付。
- **语音**　录音重试复用会话原件。合成失败保留台词，[单泡恢复](../backend/features/conversation/reply_audio.py)绑定原台词、音色和演绎。历史读取不触发即时自动播放。
- **附件**　引用须核对账户、会话与目标位置。签发的媒体 ID、合格候选和实际文件绑定原请求与槽位。[迟到作品](../backend/workflows/chat/media_followup.py)按消息 ID 和投递位置补回原会话，消息已删就停止补建。
- **失败**　[供应商回退](../backend/infrastructure/ai/llm_fallback.py)限交付前的可回退错误。正文已交付、取消或结果未知时停止切换。建连有时限，读写等待可取消。重试最终回复沿用原输入和已完成的工具结果。停止、删历史或非幂等提交结果未知时，先核对外部副作用。

### 全双工实时语音通话

仅[非自动化、非子任务的陪伴会话](../backend/entrypoints/http/routes/realtime_voice.py)可通话，同一账户同时限一路。独立 WS 传 JSON 控制帧与二进制 PCM，伙伴接听且设备就绪才接通。插话推进回合与播放代次，丢弃旧帧。

用户发言只保存最终转写。中断时[通话编排](../backend/workflows/realtime_voice.py)保留已确认气泡和已发出首块音频的整句台词。断线、挂断或重启按原通话结算，正文从通话详情读取。

### 预设记忆与来源

[记忆范围](../backend/features/conversation/memory_scope.py)由服务端按发起账户与会话预设确定，委派继承，自动化会话不能使用长期记忆。模型参数不能扩大范围。学习限授权内原始证据，失效或遗忘的资料退出召回，人工编辑须提交预期版本。

[资讯](../backend/features/topics/README.md)按账户授权、原批次窗口与凭证修订采集，保留原文时间、链接和实际取得的范围。分享记录随消息提交，反馈只绑定本账户已分享的来源，独立于用户发言。

## 生活与调度

### 生活状态与生活事件

对话、夜间、日记和画面共用[生活状态](../backend/features/life/context.py)。叙事、计划、虚拟日常与实际成果保留各自属性。用户暂停的事项须由用户明确恢复。未受理步骤复核当前状态和授权，已受理步骤按原身份核对。未知结果保持未决，[结项](../backend/workflows/life_decisions.py)须有实际成果。

两端从[生活轨迹](../backend/entrypoints/http/routes/companion_life.py)读取公开内容，收到更新后重新查询。私下经历仅公开明确选出的部分。[近况附件](../backend/workflows/life_media.py)独立引用当时交付的文件。

### 调度

| 场景 | 触发与恢复 |
|---|---|
| [作息](../backend/workflows/companion_rhythm.py)与[主动联系](../backend/workflows/automation/companion_turns.py) | 依据本地时区和已存计划恢复现况，按实际参与记录交流。可留言、沉默或等待，延后回复回原会话。现场互动要求最新桌面信号，到期复核授权、频率与情境，提交前检查是否有优先处理的用户发言 |
| [Cron](../backend/entrypoints/scheduler/cron.py) | `special` 发起陪伴回合，`standard` 用独立任务会话。普通任务推进调度与登记触发同事务，同一任务串行，最多保留一个后续触发。中断后可能已有外部影响则保留未知结果。桌面离线可执行云端步骤 |
| [夜间](../backend/workflows/nightly/scheduling.py) | 按有效时区与目标日认领。新动作须在本地窗口内，已提交工作按原句柄收尾。写作、反思与联系只采用已确认成果 |

### 日记

[夜间工作流](../backend/workflows/nightly/journal_nightly.py)按账户本地日决定是否写作，使用当天交流和可披露资料，保留虚拟情景的性质。正文只读，索引可重建。日记、生活记录与通知由原业务结算。打开正文且实际可读后才[确认已读](../backend/entrypoints/http/routes/companion_journal.py)。

## 伙伴与资产

- **引导**　按[已保存的人设与阶段](../backend/entrypoints/http/routes/onboarding.py)、素材确认状态接续，完成时绑定首次问候意图。两端编辑保留起始值，冲突时保留草稿并重取现值。
- **形象与声音**　已确认的头像提供面容参考，确认全身图后[建立身份版本](../backend/features/appearance/avatar_service.py)。透明准备与候选复核分别记录。[声音试听](../backend/features/media/voice_operations.py)绑定账户、输入与候选版本，确认才生效。
- **环境**　[场景草稿](../backend/entrypoints/http/routes/companion_scenes.py)按服务端标识同步绘图说明、参考图与待上传状态。重绘核对原任务和候选，通过后原位换图。此前保留旧成品，已冻结的画面沿用原版本。
- **自主添置**　生活、聊天与夜间共用[账户与执行资格](../backend/workflows/life_capabilities.py)。制作、入库、采用和显示分别确认。动作按已入库定义冻结，重评核对定义修订。
- **穿着**　手动换装、自主换装和设置人物壁纸更新[同一份穿着](../backend/features/visuals/wardrobe.py)。两端、备片、生活、夜间和桌面互动读取当前造型。陪伴回复在生成前读取名称与描述，含工具续轮、通话和离线留言。手动或自主采用新造型时清除失配的人物壁纸。日常画面的临时换装规则见下文。删除造型时移除依赖它的成品和壁纸选择。

### 影像成品与呈现

[影像任务](../backend/entrypoints/http/routes/companion_visuals.py)冻结输入和预期修订。整景创作可给描述、一份参考素材或两者。图片接受参考图，视频在模型支持时还可用参考视频。草稿记录账户内句柄，受理核对原件，作品保留采用的参考供重做。

两端显示排队、修正、续查和等待状态。用户可暂停或取消制作，也可继续自己暂停的任务。自动恢复沿原任务进行，聊天失败按原因码本地化。供应商尝试、审核和取消规则见[制作与恢复](PIPELINE.md#供应商选择与失败恢复)。

每个作品 ID 只指向一份当前成品。失败、暂停、取消保留原作。生成作品审核通过后，[发布事务](../backend/features/visuals/publication.py)切换成品、使旧播放失效并登记回收。上传原件经基础校验即可收藏，自动播出另审。标题与简介描述成品中的活动或状态，地点和时段须有画面依据。保留用户标题，穿搭和布景取当前成品。

- **显示**　窗口精灵用透明主体或静态形象，桌面和生活区可用整景或环境。[播放](../client/renderer/app/workflows/visual-presentation.ts)绑定账户、成品修订、宿主与呈现代次。可见首帧回执更新“当前呈现”。视频加载失败可显示有效封面。
- **循环和换片**　已通过审核、带起始图的生成循环可直接重播。桌面跨片直连还要核对呈现代次、接续方式和起始图摘要。不同来源的常驻视频间、完整图片和视频间，在下一幅画面就绪后淡出上一幅。系统要求减少动态效果时跳过淡出。
- **待机与点播**　默认壁纸按作品 ID 取当前成品，图片静止、视频循环。有默认壁纸时，点播视频只播一次，临时图片从首帧确认起累计显示[五秒](../client/renderer/app/windows/desktop/player/engine.ts)，暂停不计时。点播指令保留“播放一次”的意图。
- **生活活动**　桌面与生活区优先响应点播、实际作息和明确公开的活动。空闲时可按[公开日常](PIPELINE.md#公开日常与备片)播放整景，即使已有默认壁纸。安睡与起身衔接实际显示的素材。可见宿主到达片段、作息或光线边界时调用 [advance_presentation](../backend/entrypoints/http/routes/companion_visuals.py)，服务端按当前时刻核对穿着并返回候选。重连直接接当前时段，未就绪或条件失配时按可用画面和待机选择回退。
- **临时换装**　只有匹配的合格成片才会触发[日常换装](../backend/features/visuals/outfit_transition.py)。穿着同步到衣柜和聊天，原壁纸选择保留，穿着不符期间不播。连续活动结束后回到原穿着。手动换装或另设壁纸优先于本段安排，保留用户的新选择。

## 桌面与本机能力

### 桌面呈现与本机启动器

[模式交接](../client/main/README.md)先保存来源与恢复目标，再移交宿主，失败回退。模式、首选屏、实际宿主与窗口可用性分别维护。跨进程托盘布局只传几何与代次。Dock 使用不透明标识，可信侧复核原生目标和操作，结果不明先查实况。[Windows](../client/desktop-windows/README.md) · [macOS](../client/desktop-macos/README.md)

### 本机工具

1. [Client 桥](../client/main/runner/bridge.ts)经 Windows 命名管道或 macOS Unix 套接字传 WebSocket 帧，使用本次启动 token。完整应用配置并取得实际能力清单后标记就绪。[Backend](../backend/runtime/tools/registry.py)只向已认证且上报该能力的在线桌面派发。离线撤销新派发资格，旧调用可收尾。
2. `call_id` 贯穿派发、执行、[日志](../runner/spirit_agent_runner/runtime/journal.py)和结果。本机断链后 [Client](../client/main/backend/gateway.ts) 按原 ID 补查，直至取得终态或到期。缺确认时只重送结果。文本或多模态返回按声明格式供模型参考，不授予权限。
3. 配置时应使工具、Client 派发与补查、[Backend 等待](../backend/runtime/desktop/ipc.py)的时限依次递增。取消发给原调用，执行端尽力收尾。断线、超时或取消后核对实际副作用。
4. 桌面操控 `computer_use` 由 `search_tools` 按需发现。是否上报取决于工具集开关和设备探测，执行还须通过系统授权与[工具校验](../runner/README.md)。
