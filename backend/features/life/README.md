# 生活状态与执行

维护生活状态、持续事项、执行步骤和经历。呈现从生活事实读取，独立于执行结算。

## 关键入口

| 修改任务 | 代码入口 |
|---|---|
| 判断与调度 | [life_decisions.py](../../workflows/life_decisions.py)、[scheduling.py](../../workflows/scheduling.py) |
| 行动、政策与执行 | [actions.py](actions.py)、[execution.py](execution.py)、[life_capabilities.py](../../workflows/life_capabilities.py)、[life_execution.py](../../workflows/life_execution.py) |
| 事项、事务与结算 | [use_cases.py](use_cases.py)、[service.py](service.py)、[settlement.py](settlement.py)、[lifecycle.py](lifecycle.py) |
| 上下文、检索与生活页 | [context.py](context.py)、[trajectory.py](trajectory.py)、[search.py](search.py)、[HTTP 路由](../../entrypoints/http/routes/companion_life.py) |
| 阅读、近况媒体与舞台呈现 | [life_reading.py](../../workflows/life_reading.py)、[episode_media.py](episode_media.py)、[life_presentation.py](../../workflows/life_presentation.py) |

## 内部约束

- 生活判断提交在同一事务保存状态、事项、步骤、事件与通知。可执行步骤和生成近况的媒体槽位随所属记录写入[持久任务](../jobs/README.md)，由同一派发器认领和接续。步骤受理与结算共用账户状态锁，模型和供应商调用在事务外执行。夜间计划通过同一租约推进关联步骤。
- 结项须有目标对应的实际证据。结果未知沿原请求或任务核对，已获生成地址但收图失败时从同一媒体链继续。
- 公开生活页、模型、执行各有独立投影。私作在受理、文件和恢复中保留访问范围。公开摘选与原件分别授权。检索索引可重建，索引故障保留已核实的事实。

## 来源与阅读上下文

- [聊天调整工具](../../entrypoints/tools/builtin/life_tool.py) 按本轮已受理消息核验逐字引文及来源 ID，语义审阅结合整批发言及修正。事项状态和请求幂等由领域层复核。
- [阅读工作流](../../workflows/life_reading.py) 保存实际取得的来源范围、笔记与已确认阅读位置。重启沿原进度继续，事项成果引用与检索索引沿各自入口维护。
- 验证并发认领、来源权限、事务回滚和重启。用户指令歧义、来源引用及经历对后续交流的影响用真实模型检验。
