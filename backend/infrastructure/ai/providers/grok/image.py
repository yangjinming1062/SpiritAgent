from typing import ClassVar

from infrastructure.ai.providers._provider_errors import raise_for_provider_response
from infrastructure.ai.providers.base import (
    ImageAsset,
    ImageGenProvider,
    ImageGenRequest,
    ImageGenResult,
)


class GrokImageGenProvider(ImageGenProvider):
    """尺寸由 aspect_ratio 控制。透明背景没有原生参数，实测输出不含 Alpha。"""

    provider_name = "grok"
    DEFAULT_BASE_URL: ClassVar[str] = "https://api.x.ai/v1"
    supports_reference_image: ClassVar[bool] = True
    supports_multiple_reference_images: ClassVar[bool] = True
    supports_environment_reference_image: ClassVar[bool] = True
    supports_image_edit: ClassVar[bool] = True

    async def generate(self, req: ImageGenRequest) -> ImageGenResult:
        if req.secondary_reference_image and not req.reference_image:
            raise ValueError("grok image_gen secondary_reference_image requires reference_image")

        payload: dict = {
            "model": self.config.model,
            "prompt": req.prompt,
            "n": req.n,
            "resolution": req.resolution or "2k",
            "quality": "medium",
        }
        if req.secondary_reference_image:
            payload["images"] = [
                {"url": req.reference_image, "type": "image_url"},
                {"url": req.secondary_reference_image, "type": "image_url"},
            ]
            payload["prompt"] = (
                "参考图对应关系：<IMAGE_0> 是输入第1图（图1），<IMAGE_1> 是输入第2图（图2）。\n\n" + req.prompt
            )
        elif req.reference_image:
            payload["image"] = {"url": req.reference_image, "type": "image_url"}
        if context_image := req.context_reference_image:
            images = payload.get("images") or [{"url": req.reference_image, "type": "image_url"}]
            images.append({"url": context_image, "type": "image_url"})
            payload.pop("image", None)
            payload["images"] = images
            duty = "，最后一张只提供环境与光线" if req.environment_reference_image else ""
            labels = "、".join(f"图{index}" for index in range(1, len(images) + 1))
            payload["prompt"] = f"参考图按{labels}的顺序提供{duty}。\n\n" + req.prompt
        if req.aspect_ratio:
            payload["aspect_ratio"] = req.aspect_ratio

        resp = await self.http_client.post(
            "/images/edits" if req.reference_image else "/images/generations", json=payload
        )
        body = raise_for_provider_response(resp, family=self.provider_name)

        urls = [item.get("url") for item in body.get("data") or [] if item.get("url")]
        if not urls:
            raise RuntimeError(f"grok image_gen returned no images: {body}")

        return ImageGenResult(images=[ImageAsset(url=url) for url in urls])
