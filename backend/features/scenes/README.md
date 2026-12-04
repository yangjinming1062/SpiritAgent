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

- 账户锁串行受理，同一个场景分别记录初次制作和原位替换任务。采纳核对当前任务并交接资产。上传源、当前成品和任务引用分别登记。
- 下载失败沿原图片结果接收。通过检查但描述失败时，重试从已保存的成品继续描述与采纳。暂停任务恢复前重新取得制作与关联生活步骤的执行资格。
- 核对上传源保留、并发替换、取消后迟到结果和重启。画幅与画面主体用实际图片检验。
