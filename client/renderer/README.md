# Client 渲染层

渲染层负责页面、会话投影、媒体和交互。窗口共用业务功能，由各自的外壳装配。

## 分层与目录

`app` 装配窗口和跨域流程，`features` 持有业务状态，`ui` 提供无业务依赖的界面原语，`shared` 提供平台端口和基础能力。跨功能经 `index.ts` 公共入口，页面装配可引用具体页面。同一规则适用于创作子域。[架构门禁](../scripts/architecture-rules.mjs)检查依赖和环，[desktop.ts](shared/platform/desktop.ts)是访问 preload 全局桥的入口。

| 改动 | 入口 |
|---|---|
| 窗口与换号交接 | [bootstrap](app/bootstrap/)、[账户切换](app/workflows/account-lifecycle.ts)、[视图快照](app/workflows/app-ui-state.ts) |
| 网关与事件 | [gateway-runtime.ts](app/runtime/gateway-runtime.ts)、[gateway-event-router.ts](app/runtime/gateway-event-router.ts) |
| 激活与引导 | [onboarding](app/onboarding/) |
| 伙伴资料、记忆与声音 | [companion](features/companion/) |
| 造型、环境、动作与影像创作 | [creation](features/creation/)、[素材复核](features/media-review/) |
| 偏好、共用组件和文案 | [settings](features/settings/)、[ui](ui/)、[字典](shared/strings/dictionaries/) |

## 事件与异步生命周期

- 应用先订阅再取快照，按账户和会话分派。事件处理归所属功能，跨域副作用由应用编排。
- 业务提交用 [resource-request.ts](shared/lib/resource-request.ts) 保存请求身份，未知结果先查回执。工作流用 [鉴权守卫](shared/lib/authed-api.ts)，组件用 [异步守卫](shared/hooks/use-async-guard.ts)，编辑结果还须核对草稿修订。
- 草稿、筛选和阅读位置按各功能所需参与交接，所属页面的临时详情态在卸载时释放。账户切换由 [storage.ts](shared/lib/storage.ts) 清理旧内存状态，旧回包不得覆盖新账户。
- [面板活动上下文](shared/context/panel-activity.tsx)传递可用资格。查看器、录音、播放及对象 URL 随所属视图或任务释放。新挂载不能恢复已取消的请求。

## 生活读取与浏览

[life](features/life/)装配生活侧栏、近况、事项与日记。阅读刷新只查询，预览按经历引用的成品版本读取。日记搜索预览不等于阅读正文。直接定位、滚动和筛选随视图快照处理。

## 角色呈现契约

| 范围 | 入口 |
|---|---|
| 精灵动作与命中 | [companion-store.ts](features/character/companion-store.ts)、[sprite-stage.tsx](features/character/sprite-stage.tsx)、[gesture.ts](features/character/sprite/gesture.ts) |
| 生活区与桌面播放器 | [life-presentation.ts](app/workflows/life-presentation.ts)、[整景舞台](features/character/surface-companion/full-scene-stage.tsx)、[背景播放器](app/windows/desktop/player/engine.ts) |
| 选片、接管与回执 | [stage-plan.ts](features/creation/visuals/stage-plan.ts)、[director.ts](features/creation/visuals/director.ts)、[performance.ts](features/creation/visuals/performance.ts) |
| 主动表现与活动上报 | [proactive-delivery.ts](app/workflows/proactive-delivery.ts)、[activity.ts](features/character/activity.ts) |
| 桌面交互与头像菜单 | [桌面窗口](app/windows/desktop/)、[desktop-avatar-orbit.tsx](app/windows/desktop/desktop-avatar-orbit.tsx) |

可见且具备资格的宿主以实显首帧确认呈现，预载只负责准备。播放失败按当前计划回退，保留仍适用的画面。精灵绘制与命中共用画面 alpha，交互停止时释放捕获。舞台变化使旧动作与回执失效。背景层与交互层按各自的生命周期释放媒体。

桌面背景播放完整影像或环境素材。背景视图就绪时取得当前媒体，随后同一媒体修订的暂停、主题和布局变化只同步状态。桌面视图按账户与修订应用更新，并为被替换或超时的播放结算回执。

透明宿主默认穿透：主进程在显隐、崩溃或挂起后复位，焦点变化只交回真实指针由渲染层重判是否捕获；指针全部抬起或窗口失焦时统一清理捕获占用，命中探测异常回退穿透。

## 会话与媒体

[conversation](features/conversation/)持各会话的历史、流式状态与待发队列，[speech](features/speech/)持合成与播放队列，[会话语音工作流](app/workflows/conversation-speech.ts)连接两者。异步结果绑定原会话，已读和收听独立结算。

流式正文只更新对应气泡，列表顺序和可见性随结构变化更新。回合终态和提交回执沿原请求核对。待发及尚未确认提交的输入完成对账后，当前窗口才可交接。

[实时通话](features/speech/realtime-call-service.ts)有独立音频生命周期，退出、锁屏或换号释放采集。[媒体查看器](features/media/)按发起视图路由预览，避免其他窗口收到同一打开事件。

## 验证入口

覆盖换窗、换号、卸载、迟到回写、声音活动资格和静止指针命中。几何、透明、焦点、GPU 回退和实际媒体播放在相应平台验证。
