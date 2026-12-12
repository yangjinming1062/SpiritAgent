import base64
from typing import ClassVar

from infrastructure.ai.error_classifier import ClassifiedError, FailoverReason, LLMRuntimeError, classify_api_error
from infrastructure.ai.providers.base import TTSProvider, TTSResult, pick_catalog_voice
from infrastructure.ai.providers.qwen._errors import raise_for_qwen_response
from infrastructure.ai.speech_contracts import SpeechStyle
from infrastructure.ai.voice_types import build_voice_catalog
from infrastructure.assets.media_download import download_media_result
from infrastructure.constants import REMOTE_ASSET_DOWNLOAD_MAX_BYTES


class QwenTTSProvider(TTSProvider):
    provider_name = "qwen"
    DEFAULT_BASE_URL: ClassVar[str] = "https://maas.qianwenaiapi.com/api/v1"
    VOICE_CATALOG = build_voice_catalog(
        provider_name,
        [
            # 标识、名称、性别、语言、匹配标签、描述
            (
                "Cherry",
                "樱桃",
                "female",
                "zh",
                ["阳光", "亲切", "自然", "女", "默认", "中文"],
                "阳光积极、亲切自然小姐姐。",
            ),
            ("Serena", "塞雷娜", "female", "zh", ["温柔", "女", "中文"], "温柔小姐姐。"),
            ("Ethan", "伊森", "male", "zh", ["阳光", "温暖", "活力", "男", "中文"], "标准普通话，阳光温暖有朝气。"),
            ("Chelsie", "切尔西", "female", "zh", ["二次元", "女友", "女", "中文"], "二次元虚拟女友声线。"),
            ("Jennifer", "珍妮弗", "female", "en", ["美语", "电影质感", "女", "英文"], "品牌级、电影质感美语女声。"),
            ("Ryan", "瑞安", "male", "en", ["美语", "张力", "男", "英文"], "节奏拉满、戏感强的美语男声。"),
            ("Katerina", "卡特琳娜", "female", "zh", ["御姐", "韵律", "女", "中文"], "御姐音色，韵律回味十足。"),
            ("Nini", "妮妮", "female", "zh", ["软糯", "甜", "女", "中文"], "软糯甜美的女声。"),
            ("Bunny", "邦尼", "female", "zh", ["萌", "萝莉", "女", "中文"], "萌属性爆棚的小萝莉。"),
            ("Neil", "尼尔", "male", "zh", ["新闻", "播音", "男", "中文"], "字正腔圆的新闻主持人声线。"),
        ],
    )

    async def synthesize(self, text: str, *, voice: str, speech_style: SpeechStyle | None) -> TTSResult:
        chosen_voice = pick_catalog_voice(voice, self.VOICE_CATALOG, provider=self.provider_name)
        payload = {"model": self.config.model, "input": {"text": text, "voice": chosen_voice}}
        resp = await self.http_client.post("/services/aigc/multimodal-generation/generation", json=payload)
        body = raise_for_qwen_response(resp)

        audio = (body.get("output") or {}).get("audio") or {}
        if data_b64 := audio.get("data"):
            raw = base64.b64decode(data_b64, validate=True)
        elif url := audio.get("url"):
            # 临时 URL 24h 过期，下载后交付字节
            try:
                raw = await download_media_result(
                    url, max_bytes=REMOTE_ASSET_DOWNLOAD_MAX_BYTES, service_base_url=self.config.base_url
                )
            except Exception as exc:
                raise LLMRuntimeError(
                    ClassifiedError(
                        FailoverReason.result_download_failed,
                        classify_api_error(exc).status_code,
                        "语音已生成，但音频下载失败。",
                    )
                ) from exc
        else:
            raise RuntimeError("Qwen TTS returned no audio")
        return TTSResult.from_audio(raw, chosen_voice)
