# 手机远程页面

由 Backend 在 `/remote/` 同源托管的浏览器应用。页面复用根 [shared](../shared/) 的 HTTP、网关与生成契约。

## 任务入口

| 改动 | 入口 |
|---|---|
| 扫码、注销和请求 | [App.tsx](App.tsx)、[Workspace.tsx](Workspace.tsx)、[api.ts](api.ts) |
| 对话与通话 | [Chat.tsx](Chat.tsx)、[chat-state.ts](chat-state.ts)、[realtime-call-service.ts](realtime-call-service.ts) |
| 生活、日记、伙伴资料 | [Life.tsx](Life.tsx)、[Diary.tsx](Diary.tsx)、[Profile.tsx](Profile.tsx)、[Memory.tsx](Memory.tsx)、[Voice.tsx](Voice.tsx) |
| 创作与素材库 | [Creation.tsx](Creation.tsx)、[asset-submission.tsx](asset-submission.tsx)、[tasks.ts](tasks.ts) |
| 草稿、结果核对与媒体 | [page-state.tsx](page-state.tsx)、[save-result.ts](save-result.ts)、[ResultPreview.tsx](ResultPreview.tsx) |

- 请求由 Remote API 适配 Cookie 和 CSRF。扫码兑换和退出串行更新身份。换号关闭旧连接，清理旧待提交并使旧回包失效。
- 对话先订阅再应用基线，未知提交持原请求身份查回执。设备会话保存草稿和阅读位置，上传文件留在本次登录内存。后台刷新保留尚未提交的编辑。
- 影像预览读取记录指定的版本。关闭视图或失去活动资格时释放所属媒体，账号失效和连接关闭时结束通话。

## 开发与验证

`pnpm --dir remote dev` 启动开发服务，[Vite 配置](vite.config.ts)维护本地端口和代理。`pnpm --dir remote build` 生成 Backend 托管产物。

覆盖重连、未知提交、保存冲突和换号。扫码、麦克风与后台恢复在 iOS Safari 和 Android Chrome 实机验证。
