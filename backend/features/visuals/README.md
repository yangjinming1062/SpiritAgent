# 影像库

拥有制作工作项、成品版本、舞台状态和播放账本。

## 关键入口

| 修改任务 | 代码入口 |
|---|---|
| 受理、重做和素材整理 | [service.py](service.py)、[interpret.py](interpret.py)、[material_selection.py](material_selection.py) |
| 生成、发布和播放素材 | [generation.py](generation.py)、[publication.py](publication.py)、[actor_asset.py](actor_asset.py) |
| 原件分析、导入队列与跨域采纳 | [imports.py](imports.py)、[import_jobs.py](import_jobs.py)、[导入工作流](../../workflows/visual_imports.py) |
| 播出资格、舞台选择与静态目标 | [eligibility.py](eligibility.py)、[stage_selection.py](stage_selection.py)、[static_presentation.py](static_presentation.py) |
| 自动备片和冻结文件 | [stage_preparation.py](stage_preparation.py)、[精灵基础准备](../../workflows/visual_preparation.py)、[asset_references.py](asset_references.py) |

## 制作与呈现

- 工作项持有冻结输入、候选和远端尝试。发布事务核对目标与预期版本，追加不可变版本、切换当前指针、登记资产并结算关联生活步骤。
- 导入按原件和条目来源去重，提交条目结论及队列进度后再续行。解除共享素材前复查引用，发布时向版本转交原件与采用资产。
- 读取刷新与呈现修订分别处理。正式播出按具体版本和冻结素材匹配播放回执。舞台、待播和静态恢复引用都纳入回收判断。
- 核对任务重放、并发发布、导入中断、迟到回执和静态恢复。供应商产物、透明播放和客户端首帧分别验收。
