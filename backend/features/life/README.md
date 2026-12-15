# 生活事项与经历

## 从判断到结算

1. [生活判断](../../workflows/life_decisions.py)与夜间计划共用[行动资格](../../workflows/life_capabilities.py)。[提交决定](use_cases.py)时在同一事务保存状态、事项、步骤、事件和通知，为可执行步骤和待生成的[近况媒体](episode_media.py)逐项登记[持久任务](../jobs/README.md)。
2. [步骤受理](execution.py)与[结算](settlement.py)共用账户状态锁。日常和夜间复用同一步骤的[执行租约](../../workflows/life_execution.py)。提交前复核资格，事务外调用模型与供应商。
3. 结果未知时核对原请求或任务，已有生成地址则继续接收。结项须有对应目标的实际证据。[舞台呈现](../../workflows/life_presentation.py)只读生活事实。

## 来源与权限

- [聊天调整](../../entrypoints/tools/builtin/life_tool.py)只接受本轮已受理消息中的逐字引文与来源 ID，结合整批发言和修正审阅。[生活模块](service.py)复核状态与幂等性。
- [阅读](../../workflows/life_reading.py)保存实际取得的原文范围、笔记和确认位置，重启从该处继续。[索引](search.py)可重建，故障不能抹去已核实事实。
- [生活页](trajectory.py)、[模型上下文](context.py)与执行分别取材。私下作品在受理、存档和恢复时须保留访问限制，公开摘选和[原件](../../workflows/life_shared_original.py)分别授权。

验证并发认领、权限、回滚和重启。用真实模型检查指令歧义、来源引用和经历对后续交流的影响。
