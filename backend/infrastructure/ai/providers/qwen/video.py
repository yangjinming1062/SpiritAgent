from typing import ClassVar, Literal

from infrastructure.ai.providers._provider_errors import response_json
from infrastructure.ai.providers.base import (
    ProviderError,
    VideoGenProvider,
    VideoGenRequest,
    VideoJobState,
    VideoJobStatus,
)
from infrastructure.ai.providers.qwen._errors import raise_for_qwen_response
from infrastructure.ai.providers.video_protocol import submitted_video, video_poll_result

# 工具层枚举（512P/768P/1080P/2K）与 wan3.0 原生档位（480P/720P/1080P）对齐；大小写不敏感。
_RESOLUTION_TO_API: dict[str, str] = {
    "512P": "480P",
    "480P": "480P",
    "768P": "720P",
    "720P": "720P",
    "1080P": "1080P",
    "2K": "1080P",
}
_DURATIONS = tuple(range(2, 31))
_STATUS_MAP: dict[str, VideoJobState] = {
    "pending": "queued",
    "running": "processing",
    "succeeded": "succeeded",
    "failed": "failed",
    "canceled": "failed",
}


class QwenVideoGenProvider(VideoGenProvider):
    provider_name = "qwen"
    DEFAULT_BASE_URL: ClassVar[str] = "https://maas.qianwenaiapi.com/api/v1"
    durations = _DURATIONS
    resolutions = ("480P", "720P", "1080P", "512P", "768P", "2K")
    supports_first_frame = True
    supports_loop_frames = True
    supports_reference_images = True
    max_reference_images = 10
    supports_adaptive_aspect_ratio = True
    aspect_ratios = ("16:9", "9:16", "1:1", "4:3", "3:4", "21:9")
    adaptive_aspect_ratio_range = (1 / 8, 8.0)
    first_frame_size_range = (240, 8000)

    def native_resolution(self, resolution: str) -> str | None:
        return _RESOLUTION_TO_API.get(resolution.upper())

    def _mode_resolutions(self, *, last_frame: bool, reference_images: bool, include_upscaled: bool) -> tuple[str, ...]:
        return "480P", "720P", "1080P"

    async def submit(self, req: VideoGenRequest) -> VideoJobStatus:
        self.validate_request(req)
        api_resolution = self.native_resolution(req.resolution or "")
        if not api_resolution:
            raise ProviderError(
                f"qwen video_gen requires resolution in {self.resolutions}, got {req.resolution!r}", status_code=400
            )

        media: list[dict] = [{"type": "reference_image", "url": image} for image in req.reference_images]
        if req.first_frame_image:
            media.append({"type": "first_frame", "url": req.first_frame_image})
        if req.last_frame_image:
            media.append({"type": "last_frame", "url": req.last_frame_image})

        model = self.config.model
        payload = {
            "model": model,
            "input": {"prompt": req.prompt, **({"media": media} if media else {})},
            "parameters": {
                "resolution": api_resolution,
                "ratio": req.aspect_ratio or "adaptive",
                "duration": req.duration,
                "prompt_extend": False,
                "watermark": False,
            },
        }
        resp = await self.http_client.post(
            "/services/aigc/video-generation/video-synthesis", json=payload, headers={"X-DashScope-Async": "enable"}
        )
        body = raise_for_qwen_response(resp)
        output = body.get("output")
        return submitted_video(output.get("task_id") if isinstance(output, dict) else None, self.config.base_url)

    async def poll(self, task_id: str) -> VideoJobStatus:
        body = raise_for_qwen_response(await self.http_client.get(f"/tasks/{task_id}"))
        output = body.get("output")
        if not isinstance(output, dict):
            raise ProviderError("Qwen video response has no task output")
        return video_poll_result(
            task_id,
            _STATUS_MAP,
            returned_id=output.get("task_id", task_id),
            status=output.get("task_status"),
            download_url=output.get("video_url"),
            error=output.get("message") or body.get("message"),
        )

    async def cancel(self, task_id: str) -> Literal["cancelled", "finished", "not_cancellable", "unsupported"]:
        resp = await self.http_client.post(f"/tasks/{task_id}/cancel")
        if resp.status_code == 404:
            return "finished"
        if resp.status_code == 400 and response_json(resp).get("code") == "UnsupportedOperation":
            latest = await self.poll(task_id)
            return "finished" if latest.status in {"succeeded", "failed"} else "not_cancellable"
        if resp.status_code == 204:
            return "cancelled"
        output = raise_for_qwen_response(resp).get("output")
        if not isinstance(output, dict) or output.get("task_id", task_id) != task_id:
            raise ProviderError("Qwen cancellation response does not identify the task")
        if output.get("task_status") == "CANCELED":
            return "cancelled"
        if output.get("task_status") in ("FAILED", "SUCCEEDED"):
            return "finished"
        return "not_cancellable"
