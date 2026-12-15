# 主动资讯与话题

[夜间采集](../../workflows/nightly/topic_discovery.py)每次请求前复查凭证修订、采集政策和时间窗口。[来源与翻页游标](store.py)同事务保存，重启按原批次续采。

[聊天选材](../../workflows/chat/topic_context.py)复核批次和会话进度，只允许引用实际送入模型的资料。分享记录随消息提交，清理消息后仍保留。[反馈](use_cases.py)只认已分享来源。生活阅读可在分享窗口外读取已存资料，不计为分享。

用有效个人登录实测[搜索和详情](../../infrastructure/web/social_sources.py)，另验凭证失效、批次中断、[原文时间与内容](../../infrastructure/web/social_content.py)及引用范围。
