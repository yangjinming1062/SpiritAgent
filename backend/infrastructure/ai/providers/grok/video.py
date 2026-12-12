from typing import ClassVar

from infrastructure.ai.models import ModelModality
from infrastructure.ai.providers.base import (
    ProviderConfig,
    ProviderError,
    VideoGenProvider,
    VideoGenRequest,
    VideoJobState,
    VideoJobStatus,
)
from infrastructure.ai.providers.grok._errors import raise_for_grok_response
from infrastructure.ai.providers.video_protocol import VIDEO_REFERENCE_IMAGE_LABELS, submitted_video, video_poll_result

_STATUS_MAP: dict[str, VideoJobState] = {
    "queued": "queued",
    "processing": "processing",
    "pending": "processing",
    "running": "processing",
    "done": "succeeded",
    "failed": "failed",
    "expired": "failed",
}

_MAX_PROMPT_CHARS = 7000

_SUPPORTED_RESOLUTIONS = ("480p", "720p", "1080p")
_RESOLUTION_TO_API = {"512p": "480p", "768p": "720p", **{value: value for value in _SUPPORTED_RESOLUTIONS}}


class GrokVideoGenProvider(VideoGenProvider):
    provider_name = "grok"
    supports_adaptive_aspect_ratio = True
    aspect_ratios = ("16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3", "21:9", "5:2")
    DEFAULT_BASE_URL: ClassVar[str] = "https://api.x.ai/v1"

    durations = tuple(range(1, 16))
    resolutions = tuple(_RESOLUTION_TO_API)
    supports_first_frame = True
    max_reference_images = 7

    def __init__(self, config: ProviderConfig) -> None:
        super().__init__(config)
        self.supports_loop_frames = (
            ModelModality.image in config.input_modalities and config.model == "grok-imagine-video-1.5"
        )
        self.supports_reference_images = self.supports_loop_frames

    def native_resolution(self, resolution: str) -> str | None:
        return _RESOLUTION_TO_API.get(resolution.lower())

    def _mode_resolutions(self, *, last_frame: bool, reference_images: bool, include_upscaled: bool) -> tuple[str, ...]:
        if last_frame or reference_images:
            return ("480p", "720p")
        # Lite 的 1080p 来自 720p 放大，原生档仅列到 720p。
        return (
            _SUPPORTED_RESOLUTIONS
            if include_upscaled or self.config.model == "grok-imagine-video-1.5"
            else ("480p", "720p")
        )

    async def submit(self, req: VideoGenRequest) -> VideoJobStatus:
        model = self.config.model

        self.validate_request(req)
        if len(req.prompt) > _MAX_PROMPT_CHARS:
            raise ProviderError(f"prompt exceeds xAI limit ({_MAX_PROMPT_CHARS} chars)", status_code=400)
        resolution = self.native_resolution(req.resolution)
        if resolution is None:
            raise ProviderError(
                f"{model} requires resolution in {_SUPPORTED_RESOLUTIONS}, got {req.resolution!r}", status_code=400
            )

        payload: dict = {"model": model, "prompt": req.prompt, "duration": req.duration, "resolution": resolution}
        if req.aspect_ratio:
            payload["aspect_ratio"] = req.aspect_ratio
        if req.first_frame_image:
            payload["image"] = {"url": req.first_frame_image, "type": "image_url"}

        if req.last_frame_image or req.reference_images:
            if model != "grok-imagine-video-1.5" or resolution not in ("480p", "720p"):
                raise ProviderError(
                    "Grok reference/first-last frame mode requires grok-imagine-video-1.5 at up to 720p",
                    status_code=400,
                )
            if req.last_frame_image:
                payload["last_frame"] = {"url": req.last_frame_image}
            if req.reference_images:
                payload["reference_images"] = [{"url": image} for image in req.reference_images]
                payload["prompt"] = (
                    VIDEO_REFERENCE_IMAGE_LABELS.format(
                        labels="；".join(f"图 {i + 1} = <IMAGE_{i}>" for i in range(len(req.reference_images)))
                    )
                    + "\n"
                    + req.prompt
                )
                if len(payload["prompt"]) > _MAX_PROMPT_CHARS:
                    raise ProviderError(f"prompt exceeds xAI limit ({_MAX_PROMPT_CHARS} chars)", status_code=400)

        resp = await self.http_client.post("/videos/generations", json=payload)
        body = raise_for_grok_response(resp)

        return submitted_video(body.get("request_id"), self.config.base_url)

    async def poll(self, task_id: str) -> VideoJobStatus:
        body = raise_for_grok_response(await self.http_client.get(f"/videos/{task_id}"))
        video = body.get("video")
        return video_poll_result(
            task_id,
            _STATUS_MAP,
            returned_id=body.get("request_id", task_id),
            status=body.get("status"),
            download_url=video.get("url") if isinstance(video, dict) else None,
            error=body.get("error"),
        )
