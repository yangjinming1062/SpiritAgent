# 预设记忆

负责按账户与预设召回、学习、人工编辑和遗忘。

| 修改任务 | 代码入口 |
|---|---|
| 审阅、证据与批次 | [memory_review.py](memory_review.py)、[memory_learning.py](memory_learning.py)、[memory_policy.py](memory_policy.py) |
| 正文、人工编辑和遗忘 | [memory_store.py](memory_store.py)、[memory_admin.py](memory_admin.py) |
| 关键词、向量召回及补索引 | [memory_retrieval.py](memory_retrieval.py) |
| 引导资料、叙事投影与提示词 | [memory_bootstrap.py](memory_bootstrap.py)、[memory_narratives.py](memory_narratives.py)、[prompts.py](prompts.py) |

## 证据与提交

- 用户事实须有同域原始用户发言。分叉按原文与时间指纹去重，排除模拟输入和伙伴叙事。
- 模型审阅在事务外进行。提交时在作用域锁内复核版本、证据和候选指纹，整批成功才推进水位。回滚后重新确认锁归属。
- 只召回有效记录。向量空间、维度或正文版本不符时保留关键词检索。补索引独立于正文提交，执行中收到的新请求留到收尾后处理。

## 修订与遗忘

人工编辑后须有新证据才能自动修改。遗忘清除正文、修订和引用，保留指纹阻止旧消息、分叉和同批证据被重新学习。撤销错误判断使用失效操作。

验证版本冲突、批次回滚、水位恢复、遗忘后分叉和重复导入。审核质量用真实模型及原始证据检验。
