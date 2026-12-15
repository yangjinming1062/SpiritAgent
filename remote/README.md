# 手机远程页面

Backend 同源托管 `/remote/`。[API](api.ts)为共享 HTTP 和网关适配 Cookie、CSRF 与连接票据。

- [扫码与退出](App.tsx)串行改写 Cookie。兑换响应中断先查当前授权。换设备身份时关闭旧连接，丢弃迟到回包，清理旧引用、待提交与取消记录。
- [对话](Chat.tsx)先订阅再读快照。按账户、设备和会话在 `sessionStorage` 保存草稿与[待确认请求](chat-state.ts)，含附件数据 URL。结果不明时用原请求查回执。身份失效或网关断开时结束[通话](realtime-call-service.ts)。
- [页面状态](page-state.tsx)按账户和设备保存阅读位置，后台刷新保留未提交编辑。[创作选图](asset-image.tsx)只留在内存。[制作提交](asset-submission.tsx)未确认时先刷新核对。[保存失败](save-result.ts)后若回读值匹配则视为成功，否则保留原错误。
- [生活](Life.tsx)按经历当时的[媒体](LifeMedia.tsx)预览，离开视图或失去活动资格即释放对应媒体。[工作区](Workspace.tsx)装配日记、伙伴、记忆、声音与创作页。

从仓库根执行 `pnpm --dir remote dev`，端口和代理见 [Vite 配置](vite.config.ts)。验证重连、未知提交、保存冲突与换号。扫码、麦克风和后台恢复须在 iOS Safari、Android Chrome 实测。
