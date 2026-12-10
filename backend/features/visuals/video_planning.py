"""影像视频的原生档位与目标画幅之间的尺寸匹配。"""

from dataclasses import dataclass
from fractions import Fraction

from infrastructure.ai.providers.base import VideoGenProvider
from infrastructure.media_geometry import centered_crop_box

from features.media.chain import FrozenMediaProvider


@dataclass(frozen=True)
class VisualVideoPlan:
    provider: VideoGenProvider
    aspect_ratio: str
    resolutions: dict[int, str]


def freeze_visual_video_plans(plans: list[VisualVideoPlan]) -> tuple[int, list[FrozenMediaProvider]] | None:
    durations: set[int] = set()
    for plan in plans:
        # 后续供应商仅在能和已选供应商共用时长时加入。
        shared = durations.intersection(plan.resolutions) if durations else set(plan.resolutions)
        if shared:
            durations = shared
    if not durations:
        return None
    seconds = min(durations)
    frozen_plans: list[FrozenMediaProvider] = []
    for plan in plans:
        resolution = plan.resolutions.get(seconds)
        if resolution is None:
            continue
        frozen = FrozenMediaProvider.from_config(plan.provider.config)
        frozen.video_resolution = resolution
        frozen.video_aspect_ratio = plan.aspect_ratio
        frozen_plans.append(frozen)
    return seconds, frozen_plans


def nearest_visual_video_resolution(
    provider: VideoGenProvider,
    *,
    duration: int,
    native_ratio: str,
    delivery_ratio: str,
    target_width: int,
    target_height: int,
    first_frame: bool = False,
    last_frame: bool = False,
    reference_video: bool = False,
) -> str | None:
    ratio = Fraction(delivery_ratio.replace(":", "/"))
    choices: list[tuple[tuple[float, int, float], str]] = []
    for resolution in provider.available_resolutions(
        duration=duration,
        first_frame=first_frame,
        last_frame=last_frame,
        reference_images=reference_video,
        reference_videos=reference_video,
    ):
        width, height = provider.resolution_size(resolution, native_ratio)
        try:
            left, top, right, bottom = centered_crop_box(width, height, ratio.numerator, ratio.denominator, alignment=2)
        except ValueError:
            continue
        # 有满足目标的原生档位时先保住细节；不能因低一档数值更近而要求客户端放大。
        shortfall = max(0.0, target_width / (right - left) - 1, target_height / (bottom - top) - 1)
        loss = 1 - (right - left) * (bottom - top) / (width * height)
        choices.append(((round(shortfall, 12), width * height, round(loss, 12)), resolution))
    choice = min(choices, key=lambda item: item[0], default=None)
    return choice[1] if choice is not None else None
