# 对话编排

桌面、手机、自动化及子任务共用的回合执行层，负责上下文、模型调用、工具及交付。

## 关键入口

| 修改任务 | 代码入口 |
|---|---|
| 操作、提交、历史修改 | [operations.py](operations.py)、[submissions.py](submissions.py)、[history_commands.py](history_commands.py) |
| 回合、工具和委派 | [orchestrator.py](orchestrator.py)、[tool_dispatch.py](tool_dispatch.py)、[delegation.py](delegation.py) |
| 上下文、系统提示词和预设 | [turn_inputs.py](turn_inputs.py)、[system_prompt.py](system_prompt.py)、[prompt_presets.py](prompt_presets.py) |
| 压缩、截断和记忆调用 | [context_compressor.py](context_compressor.py)、[message_sanitization.py](message_sanitization.py)、[native_memory.py](native_memory.py) |
| 模型回退、回复和来源核对 | [model_turn.py](model_turn.py)、[reply_delivery.py](reply_delivery.py)、[reply_links.py](reply_links.py) |
| 保存、气泡和异步交付 | [persistence.py](persistence.py)、[bubble.py](bubble.py)、[chat_emitter.py](chat_emitter.py)、[媒体跟进](../../features/conversation/media_followup.py) |

## 受理与历史

- 持久受理由账户任务持有。原输入、附件和请求身份写入[提交账本](../../features/conversation/submissions.py)，重放沿原记录。会话锁覆盖取消和写库收尾，常规回合、通话与历史修改共用会话互斥。
- 压缩以[消息 ID 覆盖边界](../../features/conversation/context_window.py)为准。分叉与恢复重映射引用。截断优先保留本轮原文与完整工具批次，回退从原输入重新装配。历史解锁按当前工具资格重验。

## 执行与交付

- 终态和结构校验由模型与回复交付入口负责。失败尝试的草稿不进入后续请求，实际正文交付后锁定供应商。延后意图与原提交记录同事务结算。
- 来源、回忆和附件依赖已查得资料及真实回执。媒体气泡按作品身份绑定，迟到结果靠[跟进处理器](../../features/conversation/media_followup.py) 幂等接续。语音合成与保存入口见 [reply_audio.py](../../features/conversation/reply_audio.py)。
- 核对完整模型请求、工具权限、压缩与重试、回退锁定、取消写库及连接关闭。语音、附件和异步作品检查最终实际交付。
