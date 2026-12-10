# 影像库

拥有制作工作项、影像成品、舞台状态和播放账本。

## 关键入口

| 修改任务 | 代码入口 |
|---|---|
| 受理、重做和素材整理 | [service.py](service.py)、[interpret.py](interpret.py)、[material_selection.py](material_selection.py)、[studio_reference.py](studio_reference.py) |
| 生成、发布和播放素材 | [generation.py](generation.py)、[publication.py](publication.py)、[actor_asset.py](actor_asset.py) |
| 原件分析、导入队列与跨域采纳 | [imports.py](imports.py)、[import_jobs.py](import_jobs.py)、[导入工作流](../../workflows/visual_imports.py) |
| 播出资格、舞台选择与静态目标 | [eligibility.py](eligibility.py)、[stage_selection.py](stage_selection.py)、[static_presentation.py](static_presentation.py) |
| 自动备片和冻结文件 | [stage_preparation.py](stage_preparation.py)、[精灵基础准备](../../workflows/visual_preparation.py)、[asset_references.py](asset_references.py) |

## 制作与呈现

- 工作项持有冻结输入、候选和远端尝试。发布事务核对预期修订、登记文件并结算关联生活步骤。影像替换撤销旧成品的活动引用并登记文件回收，播放账本保留结算结果。
- 受理和恢复入口在事务内更新工作项与[持久执行](../jobs/README.md)。用户暂停冻结认领，恢复后沿已保存的候选和供应商尝试继续。
- 工作项长期保存制作来源，检查点清理后仍可区分用户制作和系统备片。失败恢复保留检查点和候选引用，到期认领核对存续资格、用户暂停状态和原供应商尝试。等待期间释放生活步骤的执行位置。替换候选的预算与复查、下载的恢复进度分别持久化。
- 视频返工需要修正首帧时，续作使用当前已确认画面和规划指出的原因。已有供应商尝试后调整片长，续作按最低所需时长重新选择供应商，并一并保存新代次和一轮修正预算。
- 导入按原件和条目来源去重，提交条目结论及队列进度后再续行。人工复核的文件由导入任务持有，发布时向成品交接引用。升级视频持有已确认的原图文件，重新分析原图写回素材的分析记录。解除共享素材前复查引用，待确认造型被删除后可重新选择并沿用其他条目的结果。
- 读取刷新与呈现修订分别处理。正式播出按具体版本和冻结素材匹配播放回执。舞台、待播和静态恢复引用都纳入回收判断。
- 核对存量任务接管、重启与重复调度、暂停和取消、等待后恢复、并发发布、导入中断、迟到回执与静态恢复。使用真实供应商请求和成片验证审核意见是否进入下一轮制作。
