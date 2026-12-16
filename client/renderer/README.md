# Client 渲染层

`app` 装配窗口与跨域流程，`features` 管业务状态，`ui` 提供组件，`shared` 提供基础能力。跨功能和创作子域走公共入口，页面装配可直接引用页面。经[平台端口](shared/platform/desktop.ts)访问 preload。

## 状态与交接

- [启动](app/bootstrap/)先[订阅网关](app/runtime/gateway-runtime.ts)再读快照。[事件分派](app/runtime/gateway-event-router.ts)后，记忆与[素材复核](features/media-review/)按账户合并通知，重连后补读。
- [请求](shared/lib/authed-api.ts)校验账户与清理代次，组件回写还要核对[挂载状态](shared/hooks/use-async-guard.ts)和草稿修订。[面板](shared/context/panel-activity.tsx)决定交互资格。[换号清理](shared/lib/storage.ts)后重挂载不能恢复已取消任务。
- [自动保存](shared/hooks/use-auto-save.ts)只保留在途写入和最新编辑。离页提交防抖期内的编辑，失败须显式重试。

## 会话与生活

- [对话](features/conversation/)按会话保留历史和队列，流式更新只改对应气泡。[恢复](app/runtime/history-recovery.ts)时即使已重放事件，仍须按原请求[核对提交](features/conversation/submission/recovery.ts)。待发和未确认消息处理完才可交接。
- [历史分页](features/conversation/history-pages.ts)靠近视口或跳转时展开，离屏按实测高度占位。保留选区、焦点、展开状态与播放进度。换窗按消息和段内位置恢复。引用跳转不能把不连续页拼成同一回合。
- [语音](app/workflows/conversation-speech.ts)分别记录已读、收听与断点。[通话](features/speech/realtime-call-service.ts)按会话独立采集。[媒体预览](features/media/)归发起视图，最后一位使用者释放对象 URL。
- [生活页](features/life/)展示经历当时的影像附件。[日记](features/life/diary/)按月合并，保留请求期间新增的条目。仅前台可读的正文进入阅读区才报已读，搜索摘要除外。

## 形象与呈现

[引导](app/onboarding/)与[伙伴资料](features/companion/)管理身份、记忆和[音色](features/speech/voice.ts)。[创作](features/creation/)管理造型、环境、动作和影像。

- [精灵](features/character/sprite-stage.tsx)与[手势](features/character/sprite/gesture.ts)按同一透明度判定命中，异常回退穿透。指针全抬起或失焦时释放捕获。
- [舞台计划](features/creation/visuals/stage-plan.ts)与[导演](features/creation/visuals/director.ts)按服务端候选选片。活动边界重取当前画面，后台任务进度不代表正在播放。[生活区](app/workflows/life-presentation.ts)与[桌面](app/windows/desktop/)按实际首帧确认，失败保留仍适用的画面。[回执](features/creation/visuals/performance.ts)按播放和客户端身份串行交付，重试不重新点播。
- [背景播放器](app/windows/desktop/player/engine.ts)仅在媒体修订变化时换源，暂停、换主题与调整布局只同步状态。换号或退出桌面时释放播放器与背景数据。
- [舞台双缓冲](shared/lib/stage-video-layer.ts)和桌面共用[换片过渡](shared/lib/video-transition.ts)。不同循环间、完整图片与视频间交接时保留上一幅可见画格，按原位置和裁切淡出。透明角色在独立合成层内同步淡入，避免新轮廓提前露出。回执、透明命中和媒体租约仍跟随视频，暂停、清空或卸载时释放过渡帧。

验证换窗、换号、卸载、迟到回写和播放资格。实机检查静止指针命中、透明、几何、焦点、GPU 回退与音视频播放。
