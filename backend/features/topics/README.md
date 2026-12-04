# 主动资讯与话题储备

维护采集批次、来源快照、分享记录和反馈。夜间工作流负责检索与精选，各平台适配器负责采集。

| 修改任务 | 代码入口 |
|---|---|
| 批次、来源和使用记录 | [models.py](models.py)、[store.py](store.py)、[夜间检索](../../workflows/nightly/topic_discovery.py) |
| 聊天资料、引用和反馈 | [系统提示词](../../workflows/chat/system_prompt.py)、[引用绑定](../../workflows/chat/reply_links.py)、[use_cases.py](use_cases.py) |
| 平台及账户凭证 | [平台注册](../../infrastructure/web/social_platforms.py)、[采集适配器](../../infrastructure/web/social_sources.py)、[凭证校验](../../infrastructure/web/social_credentials.py)、[内容校验](../../infrastructure/web/social_content.py) |

- 搜索页将来源和下一游标共同提交。批次恢复读取原检查点，每次平台请求复核账户凭证修订、采集政策和夜间窗口。
- 来源须有实际正文及可核对的原文时间。模型判断兴趣，分享引用按获准范围核对。分享事实随消息提交，并在原消息清理后保留。生活阅读独立读取已保存来源。
- 核对凭证失效、批次续跑、引用的日期与原文范围。搜索和详情使用有效个人登录实测。
