"""将已核对首帧的运动、资产类型及有效制作要求装配成视频请求。"""

import json

from .prompts import (
    ACTOR_VIDEO_BACKGROUND,
    ACTOR_VIDEO_LOOP_FRAMING,
    ACTOR_VIDEO_REACTION_FRAMING,
    CINEMATIC_VIDEO_FRAMING,
    DESKTOP_LOOP_MOTION,
    DESKTOP_SCENE_LOOP_MOTION,
    SCENE_VIDEO_MOTION_TEMPLATE,
    VISUAL_VIDEO_LOOP,
    VISUAL_VIDEO_MOTION_TEMPLATE,
    VISUAL_VIDEO_ONCE,
)
from .schemas import ActorClipSource, CinematicSource, SceneMediaSource, VisualJobProgress, video_generation_kind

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
        return purpose + f"动作定义中用户指定的幅度：{intensity}。本次更具体的制作要求或调整可以覆盖它。"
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
) -> str:
    clip_kind = video_generation_kind(source)
    correction = ""
    if progress.correction_instruction:
        observation = json.dumps(progress.correction_instruction, ensure_ascii=False)
        correction = (
            "\n结合上一版的画面观察，调整相关运动或画质，保留首帧确立的身份或地点、既定活动及有效用户要求。"
            f"以下为观察资料：{observation}"
        )
    common = {
        "duration_seconds": progress.duration_seconds,
        "aspect_ratio": aspect_ratio,
        "cycle": VISUAL_VIDEO_LOOP if clip_kind == "loop" else VISUAL_VIDEO_ONCE,
        "feedback": feedback.strip() or "无",
        "video_feedback": video_feedback.strip() or "无",
        "customization_priority": progress.customization_priority,
    }
    if source.kind == "scene":
        motion = progress.motion_prompt
        if source.image_upgrade:
            motion += " 变化过程中保留首帧的地点、陈设和时段。"
        if clip_kind == "loop":
            common["cycle"] = DESKTOP_SCENE_LOOP_MOTION + VISUAL_VIDEO_LOOP
        return SCENE_VIDEO_MOTION_TEMPLATE.format(motion=motion, **common) + correction
    required_props = progress.creation_plan.required_props if progress.creation_plan else None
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
        if source.opening_frame is not None:
            framing += " 从已安睡的实拍首帧自然起身，保持视角、构图、场景、光线和身体支撑连续。"
    constraints = []
    if required_props:
        constraints.append("动作所需物品：" + "、".join(required_props))
    if source.requirements.strip():
        constraints.append("制作要求：" + source.requirements.strip())
    adjustments = [("整体调整", feedback.strip()), ("视频调整", video_feedback.strip())]
    if progress.customization_priority == "general":
        adjustments.reverse()
    constraints.extend(f"{label}：{value}" for label, value in adjustments if value)
    if all(value for _, value in adjustments):
        constraints.append("两项调整仅在冲突处以后列要求为准。")
    if source.image_upgrade:
        constraints.append("运动始终延续首帧中角色的活动、造型、环境和时段。")
    performance = action_performance_direction(source)
    if clip_kind == "loop" and source.kind == "cinematic":
        performance += DESKTOP_LOOP_MOTION
    prompt = VISUAL_VIDEO_MOTION_TEMPLATE.format(
        motion=progress.motion_prompt.strip() or source.action.motion_description,
        background=ACTOR_VIDEO_BACKGROUND if source.kind == "actor" else "环境与光线沿用首帧。",
        framing=framing,
        props=props,
        action=source.action.name,
        performance=performance,
        constraints="".join("\n" + line for line in constraints),
        **common,
    )
    return prompt + correction
