# 动作素材

维护动作定义、内置目录及语义评审。成品质量由制作链检查。

| 修改任务 | 代码入口 |
|---|---|
| 描述转草稿、受理、编辑与查询 | [interpret.py](interpret.py)、[service.py](service.py)、[queries.py](queries.py) |
| 内置动作与设计指引 | [presets.py](presets.py)、[prompts.py](prompts.py)、[语义词表](../media/visual_semantics.py) |
| 评审、资产保护与停机恢复 | [review.py](review.py)、[asset_references.py](asset_references.py)、[lifecycle.py](lifecycle.py) |

- 内置动作按 `preset_key` 匹配，启动同步保持动作 ID 与已冻结的成品引用。动作设计指引由可设计动作的模型调用共享。
- 受理按账户锁去重，评审按修订认领与写回。复核技术失败、编辑或恢复导致的旧结论迟到。关联生活步骤同事务结算，已终结步骤保持历史结果。
- 验证重复提交、引用缺失、并发编辑、取消与重启。语义评审质量使用真实输入验证。
