# 形象与媒体制作

## 身份、造型与参考输入

按制作目标选参考。先核对模型实际收到的文件、顺序和用途，再查成品。

| 输入 | 决定什么 | 容易混淆的边界 |
|---|---|---|
| [头像](../backend/features/appearance/prompt_assembly.py)与[全身](../backend/features/appearance/fullbody_reference_prompt.py) | 面容与物种看已确认头像，身体结构看全身 | 身份变更须用户采纳。后台另备[视觉观察](../backend/features/appearance/background_tasks.py)，供无图对话和规划判断可见特征与动作条件 |
| [衣柜](../backend/features/appearance/outfit_service.py) | 穿搭的辨认与复现 | 旧造型可用当前全身补足身体参考。用于透明呈现的全身和衣柜成品须通过[透明 PNG 检查](../backend/infrastructure/video_processing/image.py) |
| [环境](../backend/features/scenes/service.py) | 地点、布置和活动条件 | 生成或上传后检查、适配并描述。上传原件与展示图分存 |
| [动作](../backend/features/action_library/review.py) | 行为、必要道具和适用条件 | 定义独立评审，具体表现看成片 |

## 组合影像制作

透明主体、环境和整景共用工作项。[受理](../backend/workflows/visuals_companion.py)冻结组合，[规划](../backend/features/visuals/creation.py)确定活动与起始画面，[生成](../backend/features/visuals/generation.py)交付图片或制作视频。发布与开播分别确认，见[影像成品与呈现](PROTOCOL.md#影像成品与呈现)。

整景创作的[参考素材](../backend/features/visuals/studio_reference.py)参与[匹配与规划](../backend/features/visuals/interpret.py)。

- 参考图按显示方向缩放为 PNG，引导起始画面构图。已选环境用于规划与复查。
- 参考视频按时间取样供规划。原视频和已检查的开场画面一起交给支持两者的供应商，循环成片仍须检查接点。持久队列保存账户文件路径，提交前读取媒体。

[视频规划与审核](../backend/features/visuals/prompts.py)遵守用户指定的过程、速度、频率与幅度，其余按活动需要决定。

| 用途 | 制作与验收 |
|---|---|
| 常驻循环 | 选能持续的阶段。安静陪伴可用自然微动，阅读和工作保留必要动作。整景与透明主体结合带时间的完整画面、面部局部及同位置头肩画格，分别核对段内运动、持续时间与首尾衔接。仅改运动时复核已确认首帧的文件摘要，保留活动与必要物品 |
| 单次播放 | 完成目标所需过程并自然收束，允许结束状态与开场不同 |

### 固定机位的角色循环

1. 运动规划根据首图和明确要求判断动作能否在段内自然经过开场姿态。只有机位、支撑和整体构图稳定的局部动作才适合 `steady_loop`。运镜、明显转身、顺序动作、参考视频与单次播放沿用各自的制作方式。
2. [本地视频供应商](../backend/infrastructure/ai/providers/local/video.py)支持 `MiniMaxH3AddGuide` 时，使用同一张适配后的图片约束首尾和中段，保留原生帧率与采样尺寸。该尝试跳过逐帧超分和独立的面部重绘。排队前保存导引图路径、摘要和预期帧数，恢复时按原尝试核对。作品中的原始输入图与成片实际首帧仍分别登记。
3. [细节恢复](../backend/infrastructure/video_processing/loop_detail.py)核对时间轴、开场和段内构图。采样网格裁掉的窄边从原图补回，避免切换时景别跳变。按双端光流对齐原图纹理，保留当前帧的局部受光、遮挡和新出现的表面。重复闭合点只播放一次。若偏差过大，交回已有的修正流程。透明主体继续逐帧抠像并生成命中遮罩。
4. [面部采样](../backend/infrastructure/video_processing/face_timeline.py)用对齐的缩略图定位短时变化，再从原帧取前后局部，按实际秒数区分眨眼与持续闭眼。能取得头像与局部时，身份和面部专项共用一张同屏对照图，分开判断是否同一角色和五官成像是否稳定。活动与道具在完整画面中核对。
5. [审核总览](../backend/features/media/review_evidence.py)保留头肩固定取景，并在能定位变化时补充同一区域的首尾和两个段内时刻，避免只看同一呼吸阶段。亮度差仅用于选图。透明主体的头部坐标以独立首帧为准。

身份、目标、画质和面部检查都以实际交付视频为准。验收时原速连续播放，再慢看动作接触、发丝边缘与首尾接点。

## 原件导入与聊天出镜

- [原件导入](../backend/workflows/visual_imports.py)分别保存原件和备注。[内容分析](../backend/features/visuals/import_reasoning.py)能唯一匹配时复用素材，多项可能匹配时等用户选择。提取或补全后审查，保留提取方式与依据。原件收藏与自动展示资格分别判断。
- [聊天出镜](../backend/features/appearance/visual_identity.py)按目标冻结身份和造型。画面与穿着一致时可复用出镜画格，临时造型要求只影响本次。聊天视频用本次参考，组合视频另有已审首帧。通过后[补回原会话](../backend/workflows/chat/media_followup.py)。

## 供应商选择与失败恢复

新制作按配置顺序匹配参考、编辑、时长与画幅。续作查原任务的冻结输入、候选和供应商尝试。**结果未知时禁止重复付费提交。**

| 现象 | 从哪里继续 |
|---|---|
| 排队、限流或取消 | [视频队列](../backend/features/media/video_queue/service.py)按供应商与凭据排队，限流冷却后继续。未提交可离队，已受理须等远端确认终态 |
| 提交后断线 | 有任务 ID 则自动续查，成功交付须有成品地址。模型卡删除或供应商卡重建后，只要账户还能使用原供应商类型、端点和密钥，就能续查。供应商确认不可查，或未取得 ID 且接单不明时，终止本次制作并保留尝试身份 |
| 下载、审核中断或用户暂停 | 暂停期间保留原结果。下载中断沿用原地址和已冻结的局部制作，审核复用[候选与证据](../backend/features/media/review_evidence.py)。分槽独立保存。按任务核对文件、身份、目标和画质。[人工采纳](../backend/features/media/manual_reviews.py)限支持的业务与版本，保留原结论 |
| 影像未通过 | [修正](../backend/features/visuals/correction.py)保留身份、素材和目标，按意见修首帧、改动作或按冻结顺序切换供应商。视频由规划模型把观察转成新拍摄要求。图片升级保留原图。同条件最多自动修正[三轮](../backend/features/visuals/schemas.py)，用尽后等相关模型或策略变化。工具或服务故障时，待依赖恢复后续作 |

## 提示词排查

从[文本与装配](../backend/README.md#提示词定位)追到实际请求、原始返回、落盘与显示。重点核对参考缺失或变更、透明度、编码、部分交付与中断续作。留存脱敏请求、参考顺序、参数、成品与判据。[调试命令](../scripts/README.md#提示词调试) · [媒体质量样本](../scripts/README.md#媒体质量样本)
