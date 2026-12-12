# 场景

维护环境素材、制作和原位换图。

## 场景改动链

| 修改任务 | 代码入口 |
|---|---|
| 创建、上传、分析及换图 | [service.py](service.py)、[generation_state.py](generation_state.py)、[http_use_cases.py](http_use_cases.py) |
| 导入、生成和检查 | [import_materials.py](import_materials.py)、[prompt_assembly.py](prompt_assembly.py)、[场景检查](../media/scene_review.py) |
| 外部接口和快照 | [HTTP 路由](../../entrypoints/http/routes/companion_scenes.py)、[queries.py](queries.py) |
| 恢复与资产引用 | [lifecycle.py](lifecycle.py)、[asset_references.py](asset_references.py) |

## 状态与恢复

- 账户锁串行受理。初次制作和换图分别持有任务，换图等待账户恢复时保留原图和任务。上传提交回执丢失时核对任务、阶段和文件。
- 下载失败沿用原结果。描述失败从已保存的成品继续。恢复前核对制作与关联生活步骤的执行资格，采纳时核对当前任务并交接资产。
- 核对上传源保留、并发替换、取消后迟到结果和重启。画幅与画面主体用实际图片检验。
