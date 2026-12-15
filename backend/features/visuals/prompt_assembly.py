"""将已核对首帧的运动、资产类型及有效制作要求装配成视频请求。"""

from .prompts import (
    ACTOR_VIDEO_BACKGROUND,
    ACTOR_VIDEO_LOOP_FRAMING,
    ACTOR_VIDEO_REACTION_FRAMING,
    CINEMATIC_VIDEO_FRAMING,
    SCENE_VIDEO_MOTION_TEMPLATE,
    STEADY_LOOP_SHOT,
    VISUAL_VIDEO_LOOP,
    VISUAL_VIDEO_MOTION_TEMPLATE,
    VISUAL_VIDEO_ONCE,
    VISUAL_VIDEO_REFERENCE_FRAMING,
)
from .schemas import (
    ActorClipSource,
    CinematicSource,
    SceneMediaSource,
    VisualJobProgress,
    studio_video_metadata,
    video_generation_kind,
)

_PERFORMANCE_EFFECTS = {
    "idle": "适合持续停留的安静陪伴画面",
    "sustained": "持续投入同一项活动的画面",
    "reaction": "完成一次活动或回应，并自然收束",
}
_MOTION_EFFECTS = {
    "subtle": "整体动态轻微、安定",
    "normal": "按日常自然的幅度表达",
    "expressive": "呈现清楚、舒展的较大动作",
}


def action_performance_direction(source: ActorClipSource | CinematicSource) -> str:
    action = source.action
    role = "sustained" if source.image_upgrade and action.clip_kind == "once" else action.performance_role
    purpose = _PERFORMANCE_EFFECTS[role] + "。"
    intensity = _MOTION_EFFECTS[action.motion_intensity]
    if action.motion_intensity_explicit:
        return purpose + f"动作定义中用户指定的幅度：{intensity}。本次更具体的制作要求或调整仅在同一维度优先。"
    if action.motion_intensity != "normal":
        return purpose + f"动作素材的幅度参考：{intensity}。实际幅度由当前活动需要决定。"
    return purpose


def video_generation_prompt(
    source: ActorClipSource | CinematicSource | SceneMediaSource,
    progress: VisualJobProgress,
    *,
    aspect_ratio: str,
    feedback: str,
    video_feedback: str,
    steady_loop: bool,
) -> str:
    clip_kind = video_generation_kind(source)
    if steady_loop:
        # 运动规划已按优先级整合用户要求。重复附加旧方案中的可选动作，会让视频模型把它们当作分镜。
        background = ACTOR_VIDEO_BACKGROUND if source.kind == "actor" else ""
        return background + STEADY_LOOP_SHOT.format(motion=progress.motion_prompt)
    constraints = []
    if source.kind != "scene" and source.action.motion_intensity_explicit:
        constraints.append("动作定义中用户指定的幅度：" + _MOTION_EFFECTS[source.action.motion_intensity])
    if source.requirements.strip():
        constraints.append("制作要求：" + source.requirements.strip())
    adjustments = [(label, value.strip()) for label, value in (("整体调整", feedback), ("视频调整", video_feedback))]
    if progress.customization_priority == "general":
        adjustments.reverse()
    constraints.extend(f"{label}：{value}" for label, value in adjustments if value)
    if constraints:
        constraints.append("同一维度有更具体的本次制作要求或调整时，按最后列出的要求执行，保留其余要求。")
    common = {
        "duration_seconds": progress.duration_seconds,
        "aspect_ratio": aspect_ratio,
        "cycle": VISUAL_VIDEO_LOOP if clip_kind == "loop" else VISUAL_VIDEO_ONCE,
    }
    if source.kind == "scene":
        motion = progress.motion_prompt
        if source.image_upgrade:
            motion += " 变化过程中保留首帧的地点、陈设和时段。"
        return SCENE_VIDEO_MOTION_TEMPLATE.format(
            motion=motion, constraints="".join("\n" + line for line in constraints), **common
        )
    required_props = progress.creation_plan.required_props if progress.creation_plan else None
    uses_reference_video = studio_video_metadata(source) is not None
    props = "使用首帧已有的物品，保持这些物品与角色的真实接触，不引入额外物品。"
    if source.kind == "actor" and required_props == []:
        props = "角色使用自身动作完成活动，首帧中空着的手保持空着，原有穿戴和随身物品随角色自然运动。"
    if source.kind == "actor":
        if source.opening_frame is not None or "sleeping" in source.action.semantic_tags:
            framing = (
                "保持首帧的固定全身景别、镜头位置和主体比例，连续保留身体支撑，醒来或安睡期间自然停留在原活动区域。"
            )
        else:
            framing = ACTOR_VIDEO_LOOP_FRAMING if clip_kind == "loop" else ACTOR_VIDEO_REACTION_FRAMING
    else:
        framing = CINEMATIC_VIDEO_FRAMING
        if uses_reference_video:
            framing = VISUAL_VIDEO_REFERENCE_FRAMING + framing
        if source.opening_frame is not None:
            framing += " 从已安睡的实拍首帧自然起身，保持视角、构图、场景、光线和身体支撑连续。"
    if required_props:
        constraints.insert(0, "动作所需物品：" + "、".join(required_props))
    if source.image_upgrade:
        constraints.append("运动始终延续首帧中角色的活动、造型、环境和时段。")
    return VISUAL_VIDEO_MOTION_TEMPLATE.format(
        motion=progress.motion_prompt,
        background=ACTOR_VIDEO_BACKGROUND if source.kind == "actor" else "",
        framing=framing,
        opening="时长 " if uses_reference_video else "从首帧开始，",
        props=props,
        constraints="".join("\n" + line for line in constraints),
        **common,
    )
