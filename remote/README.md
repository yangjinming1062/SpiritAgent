# 手机远程页面

由 Backend 在 `/remote/` 同源托管的独立浏览器应用。本文维护浏览器侧状态、请求和资源生命周期。

## 任务入口

| 改动 | 入口 |
|---|---|
| 登录、退出、连接和请求 | [App.tsx](App.tsx)、[Workspace.tsx](Workspace.tsx)、[api.ts](api.ts) |
| 实时通话、麦克风和播放 | [use-voice-recording.ts](use-voice-recording.ts)、[realtime-call-service.ts](realtime-call-service.ts) |
| 会话、提交与话题反馈 | [Chat.tsx](Chat.tsx)、[chat-state.ts](chat-state.ts)、[ChatMessage.tsx](ChatMessage.tsx)、[TopicLink.tsx](TopicLink.tsx) |
| 日记与已读 | [Diary.tsx](Diary.tsx) |
| 生活近况、事项与阅读成果 | [LifeSummary.tsx](LifeSummary.tsx)，由 [Life.tsx](Life.tsx) 装配 |
| 资料、记忆与声音 | [Profile.tsx](Profile.tsx)、[Memory.tsx](Memory.tsx)、[memory-state.ts](memory-state.ts)、[Voice.tsx](Voice.tsx) |
| 生活与创作入口 | [Life.tsx](Life.tsx)、[Creation.tsx](Creation.tsx) |
| 素材、动作与影像 | [SceneLibrary.tsx](SceneLibrary.tsx)、[Wardrobe.tsx](Wardrobe.tsx)、[Actions.tsx](Actions.tsx)、[Visuals.tsx](Visuals.tsx)、[VisualAnalysis.tsx](VisualAnalysis.tsx) |
| 草稿、轮询、保存核对与媒体 | [page-state.tsx](page-state.tsx)、[tasks.ts](tasks.ts)、[asset-submission.tsx](asset-submission.tsx)、[save-result.ts](save-result.ts)、[ui.tsx](ui.tsx) |

## 请求与状态边界

与 Client 共用根 `shared/` 的生成契约、HTTP、WS 核心及中性文案／错误归类，不导入 Electron 桥、桌面 store 或窗口组件。业务操作经 `RemoteApi.invoke`，适配层管理同源 Cookie、CSRF、撤销与登录失效；同页扫码保留当前连接直到兑换成功，兑换和退出串行更新 Cookie。换号后关闭原连接、清理旧设备的待提交和取消记录，迟到结果不得更新新账户。HTTP 操作不依赖 WS 当前是否在线。实时通话复用 `/api/realtime_voice/{session_id}` 协议和一次性票据，浏览器使用 AudioWorklet 将麦克风重采样为 24 kHz PCM 并播放服务端 PCM 帧；与桌面共享根 shared 的通话页与 AudioWorklet。页面切换、退到后台、身份失效和连接关闭会停止采集、清空播放队列并释放音频设备。

`RemoteGateway` 只协调事件、连接状态和会话快照。聊天先缓冲事件再应用基线，按水位合并；重放成功保留已有基线，失效才回源。未确认提交保留请求身份并先查询回执，不能借重连重复提交。话题反馈按会话去重和分批读取，同一话题共用反馈与保存状态。创作按当前素材库、作品库或工作项读取和刷新。环境、动作和影像库通过 [library-pages.ts](library-pages.ts) 记住当前筛选下已展开的页数，返回或刷新时读回该范围，读取成功后一起替换列表和游标。

近况和日记支持显式提交日期或主题搜索。搜索草稿按账户保存，迟到结果不能覆盖新查询。日记按日期分页，打开正文且页面可见并聚焦时才确认已读。生活组件读取同账户的权威快照，刷新只读取数据。查询失败时保留同一查询的可读内容，选中事项与详情按 ID 对应。

## 草稿、制作与媒体

文本草稿、筛选、子页及阅读位置按账户与设备保存在浏览器会话，参考图片仅留在本次登录内存。后台刷新不覆盖草稿或编辑起点；写入结果不明时重读并比对，确认提交值已生效才清理草稿，真实失败保留修改与原版本。描述整理的结果只在请求代次与草稿修订都未变时落地（根 `interpretation-guard.ts`）。记忆搜索、分页和展开编辑由 `memory-state.ts` 管理，收起条目不丢草稿。

手机资料、声音和记忆页使用就地编辑与底部保存；声音行内试听，遗忘与保存分开。生活页按设备会话恢复返回路径、筛选、展开范围与滚动位置；事项用原生选择框，成果就地展开。

手机只预览影像，不提交正式播放回执。制作记录与生活经历共用 [ResultPreview.tsx](ResultPreview.tsx)，展开时按成品 ID 和版本 ID 读取该版图片或视频，折叠预览或其上级记录时暂停其中的音视频。创作编辑目标与表单草稿分别保存在设备会话，上传文件只留在本次登录内存。影像制作受理结果未知时，用原请求标识与草稿核对同一工作项。素材分组、进度和可用操作复用 `shared/visual-materials.ts`，不在浏览器重做分析。图片加载失败只重取媒体。切页、隐藏、退出及身份失效停止录音、暂停音视频并释放对象 URL 和订阅。

## 开发与验证

[package.json](package.json)、[vite.config.ts](vite.config.ts) 定义开发与构建；本机开发端口为 `5175`，`/api`（含 WS）代理到 Backend `10620`，`dist/` 由 Backend 部署。图片读取与剪贴板适配归 [browser.ts](browser.ts)，样式归 [style.css](style.css)。

协议变更同时核对桌面消费者；会话恢复、未知提交、保存冲突和账户切换分别验证。扫码、麦克风、移动浏览器后台恢复需要 iOS Safari 与 Android Chrome 实机证据。
