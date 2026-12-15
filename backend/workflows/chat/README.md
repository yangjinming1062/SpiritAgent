# 对话编排

[回合编排](orchestrator.py)由桌面、手机、自动化和[委派](delegation.py)共用。

- **受理**　[账户运行态](../../runtime/chat_accounts.py)持有回合。[会话锁](operations.py)覆盖通话、回合、历史修改和取消收尾。[编辑与新输入](submissions.py)同事务绑定[提交账本](../../features/conversation/submissions.py)，提交后再清理无引用附件。
- **上下文**　[换回答](../../features/conversation/replacement.py)和恢复共用[摘要边界](../../features/conversation/context_window.py)。分叉重映射引用，[压缩](context_compressor.py)与[截断](message_sanitization.py)保留本轮原文及完整工具批次。回退复用[输入](turn_inputs.py)，重新校验[工具权限](tool_dispatch.py)。
- **交付**　[流式输出](streaming.py)交付正文后锁定供应商。终态须匹配已交付正文前缀、工具身份与参数。按连续回执恢复气泡。延后回复意图与原提交记录[同事务结算](persistence.py)。
- **引用**　[回复](reply_delivery.py)仅使用已取得的来源、回忆与附件。台词中的[媒体地址](reply_links.py)取自用户文字或工具返回。媒体按作品身份绑定，[迟到结果](media_followup.py)幂等补交。

验证[完整请求](system_prompt.py)、压缩与重试、回退锁定、取消写库、连接关闭，并核对[语音](../../features/conversation/reply_audio.py)、附件和异步作品的最终交付。
