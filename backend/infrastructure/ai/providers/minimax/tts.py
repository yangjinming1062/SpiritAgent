import asyncio
import contextlib
import json
from collections.abc import AsyncGenerator
from typing import ClassVar
from urllib.parse import urlsplit

from websockets.asyncio.client import ClientConnection
from websockets.exceptions import ConnectionClosed

from infrastructure.ai.providers._provider_errors import parse_stream_event
from infrastructure.ai.providers.base import (
    ProviderCapabilityError,
    ProviderError,
    TTSProvider,
    TTSResult,
    TTSStreamChunk,
    VoiceDesignResult,
    VoiceReferenceAudio,
)
from infrastructure.ai.providers.http import ProviderResultUnknownError
from infrastructure.ai.providers.minimax._errors import (
    check_minimax_status,
    extract_minimax_audio,
    raise_for_minimax_response,
)
from infrastructure.ai.providers.speech_style import speech_style_matches, styled_speech_text
from infrastructure.ai.speech_contracts import MiniMaxSpeechStyle, SpeechStyle
from infrastructure.ai.voice_types import build_voice_catalog
from infrastructure.logger import get_logger
from infrastructure.network import connect_service_websocket

logger = get_logger(__name__)


def _system_voice(
    voice_id: str, label: str, gender: str, language: str, *tags: str
) -> tuple[str, str, str, str, list[str], str]:
    languages = {"zh": ("zh", "中文"), "multi": ("多语言", "粤语"), "en": ("en", "英文")}
    gender_tag = {"female": "女", "male": "男"}[gender]
    return (
        voice_id,
        label,
        gender,
        language,
        [*languages[language], gender_tag, *tags],
        f"MiniMax 官方系统音色：{label}。",
    )


class MiniMaxTTSProvider(TTSProvider):
    provider_name = "minimax"
    DEFAULT_BASE_URL: ClassVar[str] = "https://api.minimaxi.com"
    supports_streaming: ClassVar[bool] = True
    VOICE_DESIGN_GUIDE = """\
用一段简洁的文字描述声音，突出性别和年龄感、声线与音色质感、习惯语气、语速与节奏。
特征应具体且协调，例如清亮柔和的声线、温柔自信的语气、缓慢沉稳的节奏。\
"""
    # 只收录已用 T2A 验证的中英文音色。
    VOICE_CATALOG = build_voice_catalog(
        provider_name,
        [
            # 标识、名称、性别、语言、匹配标签、描述
            (
                "female-chengshu",
                "成熟女性音色",
                "female",
                "zh",
                ["知性", "温柔", "成熟", "女", "稳重"],
                "温柔知性的成熟女声。",
            ),
            (
                "female-shaonv",
                "少女音色",
                "female",
                "zh",
                ["少女", "温柔", "甜", "活泼", "女"],
                "清甜的少女音，活泼温柔。",
            ),
            ("female-yujie", "御姐音色", "female", "zh", ["御姐", "清冷", "成熟", "沉稳", "女"], "清冷成熟的御姐音。"),
            ("qiaopi_mengmei", "俏皮萌妹", "female", "zh", ["萌", "可爱", "甜", "少女", "女"], "软萌可爱的少女音。"),
            (
                "male-qn-jingying",
                "精英青年音色",
                "male",
                "zh",
                ["精英", "沉稳", "成熟", "磁性", "男"],
                "沉稳干练的精英男声。",
            ),
            (
                "male-qn-qingse",
                "青涩青年音色",
                "male",
                "zh",
                ["少年", "青涩", "清新", "男", "正太"],
                "清新青涩的少年音。",
            ),
            _system_voice("Arrogant_Miss", "嚣张小姐", "female", "zh"),
            _system_voice("Attractive_Girl", "Attractive Girl", "female", "zh"),
            _system_voice("Charming_Lady", "Charming Lady", "female", "zh"),
            _system_voice("Chinese (Mandarin)_Crisp_Girl", "清脆少女", "female", "zh", "少女"),
            _system_voice("Chinese (Mandarin)_Cute_Spirit", "憨憨萌兽", "female", "zh", "萌", "卡通"),
            _system_voice("Chinese (Mandarin)_Gentle_Senior", "温柔学姐", "female", "zh", "学姐", "温柔"),
            _system_voice("Chinese (Mandarin)_HK_Flight_Attendant", "港普空姐", "female", "zh"),
            _system_voice("Chinese (Mandarin)_Kind-hearted_Antie", "热心大婶", "female", "zh"),
            _system_voice("Chinese (Mandarin)_Kind-hearted_Elder", "花甲奶奶", "female", "zh"),
            _system_voice("Chinese (Mandarin)_Mature_Woman", "傲娇御姐", "female", "zh", "御姐"),
            _system_voice("Chinese (Mandarin)_News_Anchor", "新闻女声", "female", "zh"),
            _system_voice("Chinese (Mandarin)_Soft_Girl", "软软女孩", "female", "zh"),
            _system_voice("Chinese (Mandarin)_Sweet_Lady", "甜美女声", "female", "zh", "甜"),
            _system_voice("Chinese (Mandarin)_Warm_Bestie", "温暖闺蜜", "female", "zh", "温柔"),
            _system_voice("Chinese (Mandarin)_Warm_Girl", "温暖少女", "female", "zh", "少女", "温柔"),
            _system_voice("Chinese (Mandarin)_Wise_Women", "阅历姐姐", "female", "zh"),
            _system_voice("Cute_Elf", "Cute Elf", "female", "zh", "角色", "儿童", "萌"),
            _system_voice("Serene_Woman", "Serene Woman", "female", "zh"),
            _system_voice("Sweet_Girl", "Sweet Girl", "female", "zh", "甜"),
            _system_voice("cartoon_pig", "卡通猪小琪", "female", "zh", "卡通"),
            _system_voice("danya_xuejie", "淡雅学姐", "female", "zh", "学姐"),
            _system_voice("diadia_xuemei", "嗲嗲学妹", "female", "zh", "学妹"),
            _system_voice("female-chengshu-jingpin", "成熟女性音色-beta", "female", "zh", "成熟"),
            _system_voice("female-shaonv-jingpin", "少女音色-beta", "female", "zh", "少女"),
            _system_voice("female-tianmei", "甜美女性音色", "female", "zh", "甜"),
            _system_voice("female-tianmei-jingpin", "甜美女性音色-beta", "female", "zh", "甜"),
            _system_voice("female-yujie-jingpin", "御姐音色-beta", "female", "zh", "御姐"),
            _system_voice("lovely_girl", "萌萌女童", "female", "zh", "儿童", "萌"),
            _system_voice("tianxin_xiaoling", "甜心小玲", "female", "zh", "甜"),
            _system_voice("wumei_yujie", "妩媚御姐", "female", "zh", "御姐"),
            _system_voice("Arnold", "Arnold", "male", "zh", "角色"),
            _system_voice("Charming_Santa", "Charming Santa", "male", "zh", "角色", "卡通"),
            _system_voice("Chinese (Mandarin)_Gentle_Youth", "温润青年", "male", "zh", "青年"),
            _system_voice("Chinese (Mandarin)_Gentleman", "温润男声", "male", "zh"),
            _system_voice("Chinese (Mandarin)_Humorous_Elder", "搞笑大爷", "male", "zh"),
            _system_voice("Chinese (Mandarin)_Lyrical_Voice", "抒情男声", "male", "zh"),
            _system_voice("Chinese (Mandarin)_Male_Announcer", "播报男声", "male", "zh", "主播"),
            _system_voice("Chinese (Mandarin)_Pure-hearted_Boy", "清澈邻家弟弟", "male", "zh"),
            _system_voice("Chinese (Mandarin)_Radio_Host", "电台男主播", "male", "zh", "主播"),
            _system_voice("Chinese (Mandarin)_Reliable_Executive", "沉稳高管", "male", "zh"),
            _system_voice("Chinese (Mandarin)_Sincere_Adult", "真诚青年", "male", "zh", "青年"),
            _system_voice("Chinese (Mandarin)_Southern_Young_Man", "南方小哥", "male", "zh", "少年"),
            _system_voice("Chinese (Mandarin)_Straightforward_Boy", "率真弟弟", "male", "zh"),
            _system_voice("Chinese (Mandarin)_Stubborn_Friend", "嘴硬竹马", "male", "zh"),
            _system_voice("Chinese (Mandarin)_Unrestrained_Young_Man", "不羁青年", "male", "zh", "青年"),
            _system_voice("Grinch", "Grinch", "male", "zh", "角色", "卡通"),
            _system_voice("Robot_Armor", "机械战甲", "male", "zh", "角色"),
            _system_voice("Rudolph", "Rudolph", "male", "zh", "角色"),
            _system_voice("badao_shaoye", "霸道少爷", "male", "zh", "霸气"),
            _system_voice("bingjiao_didi", "病娇弟弟", "male", "zh"),
            _system_voice("chunzhen_xuedi", "纯真学弟", "male", "zh", "少年"),
            _system_voice("clever_boy", "聪明男童", "male", "zh", "儿童"),
            _system_voice("cute_boy", "可爱男童", "male", "zh", "儿童"),
            _system_voice("junlang_nanyou", "俊朗男友", "male", "zh"),
            _system_voice("lengdan_xiongzhang", "冷淡学长", "male", "zh", "少年", "冷酷"),
            _system_voice("male-qn-badao", "霸道青年音色", "male", "zh", "青年", "霸气"),
            _system_voice("male-qn-badao-jingpin", "霸道青年音色-beta", "male", "zh", "青年", "霸气"),
            _system_voice("male-qn-daxuesheng", "青年大学生音色", "male", "zh", "青年"),
            _system_voice("male-qn-daxuesheng-jingpin", "青年大学生音色-beta", "male", "zh", "青年"),
            _system_voice("male-qn-jingying-jingpin", "精英青年音色-beta", "male", "zh", "青年"),
            _system_voice("male-qn-qingse-jingpin", "青涩青年音色-beta", "male", "zh", "青年"),
            _system_voice("Cantonese_CuteGirl", "可爱女孩", "female", "multi"),
            _system_voice("Cantonese_GentleLady", "温柔女声", "female", "multi", "温柔"),
            _system_voice("Cantonese_KindWoman", "善良女声", "female", "multi"),
            _system_voice("Cantonese_ProfessionalHost（F)", "专业女主持", "female", "multi", "主播"),
            _system_voice("Cantonese_PlayfulMan", "活泼男声", "male", "multi"),
            _system_voice("Cantonese_ProfessionalHost（M)", "专业男主持", "male", "multi", "主播"),
            _system_voice("Dutch_bossy_leader", "Bossy leader", "female", "en"),
            _system_voice("Dutch_kindhearted_girl", "Kind-hearted girl", "female", "en"),
            _system_voice("English_Graceful_Lady", "Graceful Lady", "female", "en"),
            _system_voice("English_Whispering_girl", "Whispering girl", "female", "en"),
            _system_voice("English_Aussie_Bloke", "Aussie Bloke", "male", "en"),
            _system_voice("English_Diligent_Man", "Diligent Man", "male", "en"),
            _system_voice("English_Gentle-voiced_man", "Gentle-voiced man", "male", "en", "温柔"),
            _system_voice("English_Trustworthy_Man", "Trustworthy Man", "male", "en"),
        ],
    )

    def _request_payload(self, text: str, voice: str, speech_style: SpeechStyle | None) -> dict:
        style = (
            speech_style
            if isinstance(speech_style, MiniMaxSpeechStyle)
            and speech_style_matches(speech_style, self.provider_name, self.config.model)
            else None
        )
        return {
            "model": self.config.model,
            "text": styled_speech_text(text, style) if style else text,
            "voice_setting": {
                # 自定义与声纹设计音色不在目录内，原样透传。
                "voice_id": voice or self.VOICE_CATALOG[0].id,
                "speed": style.speed if style else 1.0,
                "vol": 1.0,
                "pitch": 0,
                **({"emotion": style.emotion} if style and style.emotion else {}),
            },
            "audio_setting": {"sample_rate": 32000, "bitrate": 128000, "format": "mp3", "channel": 1},
        }

    async def synthesize(self, text: str, *, voice: str, speech_style: SpeechStyle | None) -> TTSResult:
        payload = self._request_payload(text, voice, speech_style)
        resp = await self.http_client.post("/v1/t2a_v2", json=payload)
        audio = extract_minimax_audio(raise_for_minimax_response(resp))
        return TTSResult.from_audio(audio, payload["voice_setting"]["voice_id"])

    def _stream_url(self) -> str:
        parsed = urlsplit(self.config.base_url)
        if not parsed.netloc:
            raise ProviderError("MiniMax streaming TTS requires an absolute provider endpoint", status_code=400)
        scheme = "wss" if parsed.scheme in {"https", "wss"} else "ws"
        return f"{scheme}://{parsed.netloc}/ws/v1/t2a_v2"

    @staticmethod
    def _check_event(event: dict, expected: str) -> None:
        if "base_resp" in event:
            try:
                check_minimax_status(event["base_resp"])
            except ValueError as exc:
                raise ProviderError(str(exc), status_code=502) from exc
        if event.get("event") != expected:
            detail = event.get("event") or "unknown event"
            raise ProviderError(f"MiniMax streaming TTS expected {expected}, got {detail}", status_code=502, body=event)

    async def _start_stream(self, websocket: ClientConnection, payload: dict) -> None:
        payload["event"] = "task_start"
        # 接口校验 bitrate，即使 PCM 不使用该值也保留合法码率。
        payload["audio_setting"].update(sample_rate=24000, format="pcm")
        await websocket.send(json.dumps(payload, ensure_ascii=False))
        async with asyncio.timeout(30):
            started = parse_stream_event(await websocket.recv(), channel="MiniMax streaming TTS")
        self._check_event(started, "task_started")

    async def synthesize_stream(
        self,
        text: str,
        *,
        voice: str,
        speech_style: SpeechStyle | None,
        design_prompt: str = "",
        reference_audio: VoiceReferenceAudio | None = None,
    ) -> AsyncGenerator[TTSStreamChunk]:
        if reference_audio is not None:
            raise ProviderCapabilityError("MiniMax streaming TTS does not support reference audio")
        if not text.strip():
            raise ValueError("MiniMax streaming TTS text is empty")
        payload = self._request_payload(text, voice, speech_style)
        stream_text = payload.pop("text")
        stream_url = self._stream_url()
        websocket: ClientConnection | None = None
        submitted = False
        try:
            websocket = await connect_service_websocket(
                stream_url,
                headers={"Authorization": f"Bearer {self.config.api_key}"},
                open_timeout=30,
            )
            async with asyncio.timeout(30):
                connected = parse_stream_event(await websocket.recv(), channel="MiniMax streaming TTS")
            self._check_event(connected, "connected_success")
            await self._start_stream(websocket, payload)
            submitted = True
            await websocket.send(json.dumps({"event": "task_continue", "text": stream_text}, ensure_ascii=False))
            emitted = False
            while True:
                event = parse_stream_event(await websocket.recv(), channel="MiniMax streaming TTS")
                self._check_event(event, "task_continued")
                final = event.get("is_final", False)
                data = event.get("data")
                if not isinstance(final, bool) or (data is not None and not isinstance(data, dict)):
                    raise ProviderError("MiniMax streaming TTS returned an invalid event", status_code=502)
                try:
                    audio = bytes.fromhex((data or {}).get("audio") or "")
                except (TypeError, ValueError) as exc:
                    raise ProviderError("MiniMax streaming TTS returned invalid audio hex", status_code=502) from exc
                if len(audio) % 2:
                    raise ProviderError("MiniMax streaming TTS returned incomplete PCM16", status_code=502)
                emitted |= bool(audio)
                if final and not emitted:
                    raise ProviderCapabilityError("MiniMax streaming TTS returned no audio")
                if audio or final:
                    yield TTSStreamChunk(audio, "audio/pcm;rate=24000", final, payload["voice_setting"]["voice_id"])
                if final:
                    break
            submitted = False
            with contextlib.suppress(ConnectionClosed):
                await websocket.send(json.dumps({"event": "task_finish"}))
        except (ConnectionClosed, OSError) as exc:
            if submitted:
                raise ProviderResultUnknownError("WebSocket", stream_url) from exc
            raise
        finally:
            if websocket is not None:
                try:
                    await websocket.close()
                except Exception as exc:
                    logger.warning("MiniMax socket close failed", extra={"error_type": type(exc).__name__})

    async def design_voice(self, prompt: str, *, preview_text: str) -> VoiceDesignResult:
        payload: dict = {"prompt": prompt, "preview_text": preview_text}
        resp = await self.http_client.post("/v1/voice_design", json=payload)
        body = raise_for_minimax_response(resp)
        voice_id = body.get("voice_id", "")
        if not isinstance(voice_id, str) or not voice_id.strip():
            raise RuntimeError("MiniMax voice design returned no voice_id")
        trial = TTSResult.from_audio(bytes.fromhex(body.get("trial_audio", "")), voice_id)
        return VoiceDesignResult(voice_id, trial.audio, trial.mime, self.provider_name)
