# Client 渲染层

## 分层与目录

`app` 装配窗口与跨域流程，`features` 持有业务状态，`ui` 提供组件，`shared` 提供基础能力。跨功能和创作子域经公共入口访问，页面装配可引用具体页面。通过[平台端口](shared/platform/desktop.ts)访问 preload。

| 改动 | 入口 |
|---|---|
| 换窗、换号 | [启动](app/bootstrap/)、[账户](app/workflows/account-lifecycle.ts)、[视图快照](app/workflows/app-ui-state.ts) |
| 网关 | [订阅](app/runtime/gateway-runtime.ts)、[分派](app/runtime/gateway-event-router.ts)、[历史恢复](app/runtime/history-recovery.ts) |
| 激活、伙伴、记忆、音色 | [引导](app/onboarding/)、[伙伴](features/companion/)、[音色目录](features/speech/voice.ts) |
| 造型、环境、动作与影像 | [创作](features/creation/)、[素材复核](features/media-review/) |
| 设置与通用界面 | [偏好](features/settings/)、[组件](ui/)、[字典](shared/strings/dictionaries/) |

## 事件与异步生命周期

先订阅再读快照。记忆和候选复核按账户合并通知，重连后补读。请求校验[账户与清理代次](shared/lib/authed-api.ts)，组件回写还须校验[挂载状态](shared/hooks/use-async-guard.ts)与草稿修订。[自动保存](shared/hooks/use-auto-save.ts)只保留在途写入和最新编辑，离页提交待发编辑，失败后显式重试。

[面板](shared/context/panel-activity.tsx)传递交互资格。换号由[存储层](shared/lib/storage.ts)清理旧状态，取消的任务不会随重挂载恢复。

## 生活读取与浏览

[生活页](features/life/)按经历引用的成品版本预览。[日记](features/life/diary/)按月合并，保留请求期间收到的新条目。前台正文进入阅读区后才发送已读回执，搜索摘要不计入阅读。

## 角色呈现契约

- [精灵](features/character/sprite-stage.tsx)与[手势](features/character/sprite/gesture.ts)共用画面透明度。命中异常时回退穿透，指针全部抬起或失焦后释放捕获。
- [舞台计划](features/creation/visuals/stage-plan.ts)和[导演](features/creation/visuals/director.ts)选片。[生活区](app/workflows/life-presentation.ts)与[桌面](app/windows/desktop/)按实际首帧确认呈现。失败时保留仍适用的画面。[回执](features/creation/visuals/performance.ts)按播放与客户端身份串行交付，重试不重新点播。
- [背景播放器](app/windows/desktop/player/engine.ts)只在媒体修订变化时换源。同一修订的暂停、主题和布局只同步状态。另见[主动表达](app/workflows/proactive-delivery.ts)、[活动上报](features/character/activity.ts)和[头像菜单](app/windows/desktop/desktop-avatar-orbit.tsx)。

## 会话与媒体

[对话](features/conversation/)按会话保留历史和队列。流式正文只更新对应气泡，[旧页](features/conversation/history-pages.ts)靠近视口或跳转时展开。离屏后按实测高度占位，保留选区、焦点、展开状态和播放进度。换窗按消息和段内位置恢复阅读，引用跳转不能把不连续的页拼为同一回合。提交结果不明时按原请求核对，待发与未确认输入完成对账后才可交接。

[语音工作流](app/workflows/conversation-speech.ts)分别结算已读、收听与断点。[实时通话](features/speech/realtime-call-service.ts)独立管理采集，退出、锁屏或换号时释放。[预览](features/media/)由发起视图显示，最后一个使用者释放对象 URL。

## 验证入口

覆盖换窗、换号、卸载、迟到回写、播放资格和静止指针命中。实机检查几何、透明、焦点、GPU 回退与音视频播放。
