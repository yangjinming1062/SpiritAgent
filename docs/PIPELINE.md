# 形象与媒体制作链

## 资产依赖

```mermaid
flowchart TD
    subgraph References[角色参考]
        direction LR
        Portrait[确认头像] --> Body[确认全身] --> Outfit[衣柜造型]
    end
    References --> Chat[聊天出镜]
    References --> Visual[影像制作]
    Scene[环境素材] --> Visual
    Action[动作定义] --> Visual
```

图中箭头表示素材依赖，各任务按目标选取所需参考。媒体成品与实际呈现各自生效。[影像成品与模式隔离](PROTOCOL.md#影像成品与模式隔离)

## 身份、造型与参考输入

| 参考资料 | 用途与入口 |
|---|---|
| 确认头像、全身 | 头像确定面容与物种，全身补足身体结构。[头像装配](../backend/features/appearance/prompt_assembly.py)、[全身装配](../backend/features/appearance/fullbody_reference_prompt.py) |
| 衣柜 | 记录识别和复现所需的穿搭信息。沿用旧造型时由当前全身补足身体参考。[造型制作](../backend/features/appearance/outfit_service.py)、[身份取材](../backend/features/appearance/visual_identity.py) |
| 内部视觉观察 | 确认身份后独立准备，记录辨认特征、身体结构和可见的操作条件，供无图对话及规划使用。[外观后台任务](../backend/features/appearance/background_tasks.py) |

### 编辑、上传与身份采纳

供呈现的全身和衣柜成品须通过透明 PNG 检查。身份变更由用户明确采纳。[外观入口](../backend/features/appearance/avatar_service.py)、[透明处理](../backend/infrastructure/video_processing/image.py)

### 场景创建与描述

环境要求或参考 → 环境候选 → 检查、适配、描述 → 场景成品。描述提供地点辨认、布置和活动支撑的信息。上传保留原件和派生展示图，原位重绘沿用场景任务。[场景服务](../backend/features/scenes/service.py)、[生成装配](../backend/features/scenes/prompt_assembly.py)

## 影像、动作与聊天媒体

### 组合影像制作

冻结本次组合 → 制作计划与起始画面 → 图片交付或视频制作 → 检查与发布。主体动画、环境和完整场景共用工作项机制，按用途选择参考和处理方式。[制作计划](../backend/features/visuals/creation.py)、[生成](../backend/features/visuals/generation.py)、[发布](../backend/features/visuals/publication.py)

完整场景的用户参考图上传后按显示方向缩放为 PNG，参与素材匹配、画面规划和起始画面生成。已选环境供规划与复查，图片模型使用参考图引导构图。参考视频先按时间采样供规划，原视频与已检查的开场画面一起进入供应商的参考素材模式。循环仍按成片接点验收。持久队列保存账户文件路径，在调用供应商前读取媒体。[整理](../backend/features/visuals/interpret.py) · [视频队列](../backend/features/media/video_queue/service.py)

桌面常驻视频选取活动中可以持续的片段，保留维持活动所需的动作。整景循环评审对照带时间的全帧、多个时点的面部局部和同位置的头肩画格，检查段内动作、持续时间及循环接点。安静陪伴可以用呼吸等自然微动维持。单次视频以完成活动、自然收束为目标。用户指定的幅度随动作冻结，没有明确要求时按活动需要表现。仅调整整景循环视频的运动时，核对已确认首帧的文件摘要，沿用已选定的具体活动与必要物品。[自动备片](../backend/workflows/visual_stage_preparation.py)、[视频要求与评审](../backend/features/visuals/prompts.py)

### 用户原件分析与素材提取

原件入库 → 内容理解与素材匹配 → 提取或补全 → 审查及整理。能确认唯一匹配时复用已有素材，多项仍可能匹配时等待用户选择。原件和上传备注独立保留，素材提取方式和审核依据随分析记录保存。[导入编排](../backend/workflows/visual_imports.py)、[内容分析](../backend/features/visuals/import_reasoning.py)

### 出镜图片与视频

创作目标与冻结身份、造型 → 聊天媒体任务 → 检查后交付到原会话。视频使用本次参考，组合制作另有已审起始画面。[聊天图片](../backend/workflows/chat/images.py)、[视频任务](../backend/features/media/video_jobs.py)、[消息交付](../backend/workflows/chat/media_followup.py)

### 动作素材定义与评审

定义记录可复用的行为、必要道具和适用条件，提交后可独立评审。视频实际表现按成片检查，作为该版本后续使用的依据。[动作设计](../backend/features/action_library/prompts.py)、[动作评审](../backend/features/action_library/review.py)

## 供应商选择与失败恢复

新制作按配置顺序选择满足参考、编辑、时长及画幅的供应商。续作沿冻结输入和尝试接收结果，提交结果未知时暂停再付费。[图片链](../backend/features/media/character_images.py)、[媒体进度](../backend/features/media/chain.py)、[本地适配器](../backend/infrastructure/ai/providers/local/)

### 全局视频队列

视频制作按供应商与凭据进入持久队列。限流后按冷却时间自动续行。模型卡删除或供应商卡重建后，只要原供应商类型、端点和密钥仍在账户的可用配置中，就沿原任务 ID 续查。提交结果无法确认且缺少 ID 时结束本次制作并放行后续请求，保留尝试身份以防重复提交。[队列服务](../backend/features/media/video_queue/service.py)

### 一致性检查与发布复核

检查使用冻结的参考、目标与实际候选。身份、目标、画质与文件检查构成交付依据，审阅中断可沿原证据继续。[检查证据](../backend/features/media/review_evidence.py)、[身份复核](../backend/features/media/identity_review.py)、[发布检查](../backend/features/media/review_contracts.py)

影像制作按失败原因续作。审核中断时复用原候选与证据，下载中断时接回原结果及已冻结的局部制作。用户暂停期间收到的结果随原任务保存。画面未通过检查时，制作沿用原身份、素材和目标，根据审核意见修正首帧、动作或按冻结顺序换用下一家供应商。视频返工由规划模型依据审核观察重新给出可执行的拍摄要求，供应商按本轮拍摄要求制作。图片转视频保留用户选定的原图。同一任务在相同条件下最多自动修正三轮。预算用完后等待相关模型或修正策略变化，工具或服务故障则按对应依赖的就绪情况恢复。[制作恢复](../backend/features/visuals/generation.py)

## 完整提示词链检查入口

沿上面的任务入口核对引用和提示词装配、实际供应商请求、原始返回、落盘与显示结果。按改动检查参考缺失或变更、透明和编码、部分结果、未知提交和中断续作。比较多模态效果时保留脱敏请求、参考顺序、模型参数、实际成品及判定依据。[提示词调试](../scripts/README.md#提示词调试)、[媒体质量样本](../scripts/README.md#媒体质量样本)
