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

- 确认时保存原图并推进版本。制作时一次读取版本、头像和全身图，写回时复核身份。默认透明造型独立于原图，切换身份后仍可使用。
- 续行复用冻结输入和检查证据。路径先存检查点，文件可用后随采纳登记并完成任务。下载失败沿原结果接收。
- 衣柜草稿作为正式资产保存，入柜前复查草稿与文件。仅有参考图时识别失败须中止。手动选用见 [outfit_reviews.py](outfit_reviews.py)，自主制作与生活步骤见 [outfit_jobs.py](outfit_jobs.py)。

## 后台任务与初始资产

[后台准备](background_tasks.py) 和[初始化恢复](../../workflows/onboarding/initial_appearance.py) 处理首次透明图与中断接续。[视觉事件](../../workflows/visual_events.py) 接续初始动作和基础动态，[生命周期](lifecycle.py) 管理停机与恢复。

核对身份切换、迟到结果、采纳冲突及重启。真实透明度、模型参考与客户端呈现分别验收。
