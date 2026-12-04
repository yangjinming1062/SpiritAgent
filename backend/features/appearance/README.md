# 外观

维护头像、全身身份与衣柜素材，负责制作、分析和采纳。

## 关键入口

| 修改任务 | 代码入口 |
|---|---|
| 头像、全身与候选 | [avatar_service.py](avatar_service.py)、[image_jobs.py](image_jobs.py) |
| 身份版本与视觉观察 | [identity.py](identity.py)、[visual_identity.py](visual_identity.py)、[observations.py](observations.py) |
| 衣柜制作、编辑、复核与外部导入 | [outfit_service.py](outfit_service.py)、[outfit_jobs.py](outfit_jobs.py)、[outfit_reviews.py](outfit_reviews.py)、[import_materials.py](import_materials.py) |
| 模型参考、跨域读取与文件交接 | [prompt_assembly.py](prompt_assembly.py)、[queries.py](queries.py)、[asset_bindings.py](asset_bindings.py) |

## 制作与采纳

- 身份确认保存原图并建立新版本。透明造型是独立派生素材，已有的默认造型在身份切换后仍可使用。异步准备及观察写回须匹配原身份版本。
- 头像、全身和衣柜任务继续使用冻结输入。成品路径先写到检查点，文件实际可用后在采纳事务内登记资产并完成任务。下载失败沿原结果接收。
- 衣柜草稿图按用户资产保存，确认时校验当前草稿及文件。手动和自主制作分开决定采纳资格，由 [outfit_reviews.py](outfit_reviews.py) 处理人工选用，由 [outfit_jobs.py](outfit_jobs.py) 处理关联生活步骤。

## 后台任务与初始资产

[后台准备](background_tasks.py) 和[初始化恢复](../../workflows/onboarding/initial_appearance.py) 处理首次透明图与中断接续。[视觉事件](../../workflows/visual_events.py) 接续初始动作和基础动态，[生命周期](lifecycle.py) 管理停机与恢复。

核对身份切换、迟到结果、采纳冲突及重启。真实透明度、模型参考与客户端呈现分别验收。
