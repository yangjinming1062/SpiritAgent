# 预设记忆

负责按账户与预设召回、学习、人工编辑和遗忘。

| 修改任务 | 代码入口 |
|---|---|
| 审阅、证据与批次 | [memory_review.py](memory_review.py)、[memory_learning.py](memory_learning.py)、[memory_policy.py](memory_policy.py) |
| 正文、人工编辑和遗忘 | [memory_store.py](memory_store.py)、[memory_admin.py](memory_admin.py) |
| 关键词、向量召回及补索引 | [memory_retrieval.py](memory_retrieval.py) |
| 引导资料、叙事投影与提示词 | [memory_bootstrap.py](memory_bootstrap.py)、[memory_narratives.py](memory_narratives.py)、[prompts.py](prompts.py) |

## 证据与提交

- 自动学习的用户事实须引用同域原始用户发言。分叉副本按原文与时间指纹去重，子任务的模拟输入和伙伴叙事不能作为用户证据。
- 模型审阅在事务外进行。提交在作用域锁内复核版本、证据与遗忘指纹，整批成功后才推进消息水位。事务回滚后重新确认锁的归属。
- 召回限于有效记录。向量空间、维度或正文版本不匹配时保留关键词路径。补索引失败与正文提交独立，在途期间收到的补建请求会在收尾后接续。

## 修订与遗忘

人工编辑后，自动修改须使用编辑后新证据。遗忘清除正文、修订和引用，保留指纹拦截旧消息及分叉重学。撤销错误判断使用失效操作。证据、版本和整批确认见 [memory_admin.py](memory_admin.py)。

验证版本冲突、批次回滚、水位恢复、遗忘后分叉和重复导入。审核质量用真实模型及原始证据检验。
