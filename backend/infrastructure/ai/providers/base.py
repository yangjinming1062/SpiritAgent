import math
from abc import ABC, abstractmethod
from collections.abc import AsyncGenerator, AsyncIterable, Awaitable, Callable, Collection
from dataclasses import dataclass
from enum import StrEnum
from functools import cached_property
from io import BytesIO
from typing import ClassVar, Literal, get_args
from uuid import UUID

import httpx
from mutagen import File, MutagenError
from openai import AsyncOpenAI

from infrastructure.ai.models import ModelModality
from infrastructure.ai.providers._companion_format import ChatSchemaResponsesClient
from infrastructure.ai.providers.http import get_async_client, get_http
from infrastructure.ai.speech_contracts import SpeechStyle
from infrastructure.ai.tasks import AiTaskKey
from infrastructure.ai.voice_types import VoiceEntry
from infrastructure.logger import get_logger

logger = get_logger(__name__)

# 产品对外暴露的推理强度档位（升序）。供应商实际支持集是其子集，由 ChatProvider.REASONING_EFFORTS 声明。
ReasoningEffort = Literal["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]
REASONING_EFFORT_ORDER: tuple[ReasoningEffort, ...] = get_args(ReasoningEffort)


def resolve_provider_reasoning_effort(requested: str | None, supported: Collection[str]) -> ReasoningEffort | None:
    """选择不超过请求强度的最高支持档位。"""
    if not requested:
        return None
    raw = requested.strip().lower()
    best = None
    for effort in REASONING_EFFORT_ORDER:
        if effort in supported:
            best = effort
        if effort == raw:
            return best
    return None


class ServiceType(StrEnum):
    llm = "llm"
    stt = "stt"
    tts = "tts"
    image_gen = "image_gen"
    video_gen = "video_gen"
    embedding = "embedding"


@dataclass(frozen=True)
class ProviderConfig:
    base_url: str
    api_key: str
    model: str
    service_type: ServiceType
    provider_name: str
    provider_id: UUID
    model_card_id: UUID
    context_window: int | None = None
    max_output_tokens: int | None = None
    input_modalities: frozenset[ModelModality] = frozenset({ModelModality.text})
    output_modalities: frozenset[ModelModality] = frozenset({ModelModality.text})
    task: AiTaskKey | None = None
    config_source: str = "system_default"


class BaseProvider(ABC):
    service_type: ServiceType
    provider_name: str = ""
    # 信息库未填写端点时使用；模型和预算始终由能力卡片指定。
    DEFAULT_BASE_URL: ClassVar[str] = ""
    # False 表示该能力可不带 api_key（如本机无鉴权服务）；能力链解析据此放宽空密钥
    requires_api_key: ClassVar[bool] = True

    def __init__(self, config: ProviderConfig) -> None:
        self.config = config
        if (
            config.service_type in {ServiceType.image_gen, ServiceType.video_gen}
            and ModelModality.image not in config.input_modalities
        ):
            for field in (
                "supports_reference_image",
                "supports_reference_images",
                "supports_first_frame",
                "supports_environment_reference_image",
                "supports_multiple_reference_images",
                "supports_image_edit",
                "supports_loop_frames",
            ):
                if hasattr(self, field):
                    setattr(self, field, False)
        if config.service_type == ServiceType.video_gen and ModelModality.video not in config.input_modalities:
            self.supports_reference_videos = False

    @cached_property
    def http_client(self) -> httpx.AsyncClient:
        return get_http(self.config.base_url, self.config.api_key)


class ProviderError(Exception):
    """供应商级错误；status_code 与 body 供错误分类读取。"""

    def __init__(
        self,
        message: str,
        *,
        status_code: int | None = None,
        body: dict | None = None,
        retry_after_seconds: float | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.body = body or {}
        self.retry_after_seconds = retry_after_seconds


class ProviderCapabilityError(ProviderError):
    """供应商已注册但未声明/实现本次调用需要的能力。"""


class ChatProvider(BaseProvider):
    service_type: ServiceType = ServiceType.llm

    REASONING_EFFORTS: ClassVar[frozenset[str]] = frozenset({"none", "low", "medium", "high"})
    TEMPERATURE_MIN: ClassVar[float] = 0.0
    TEMPERATURE_MAX: ClassVar[float] = 2.0
    supports_json_object: ClassVar[bool] = False
    supports_image: ClassVar[bool] = False  # 接受 input_image 部件，实际支持取决于所配置的模型
    # 接受统一输入部件；适配器负责转换为供应商的 Responses 或 Chat Completions 协议。
    supports_video: ClassVar[bool] = False
    supports_audio: ClassVar[bool] = False

    def __init__(self, config: ProviderConfig) -> None:
        super().__init__(config)
        self._client = get_async_client(config.api_key, config.base_url)

    @classmethod
    def scale_temperature(cls, normalized: float) -> float:
        return round(max(cls.TEMPERATURE_MIN, min(cls.TEMPERATURE_MAX, normalized * cls.TEMPERATURE_MAX)), 2)

    def raw_client(self) -> AsyncOpenAI:
        return self._client

    async def reasoning_param(self, requested: str | None) -> dict | None:
        effort = resolve_provider_reasoning_effort(requested, self.REASONING_EFFORTS)
        return {"effort": effort} if effort else None

    def structured_response_client(
        self, *, repair: bool, before_submit: Callable[[], Awaitable[None]] | None = None
    ) -> AsyncOpenAI | ChatSchemaResponsesClient:
        if repair:
            return ChatSchemaResponsesClient(
                self.raw_client(),
                before_submit=before_submit,
                token_parameter="max_completion_tokens" if self.config.provider_name == "mimo" else "max_tokens",
            )
        return self.raw_client()

    async def structured_response_options(
        self, schema: dict, *, name: str, allow_tools: bool, repair: bool = False
    ) -> dict:
        """供应商实际支持的结构输出参数；schema 仍由应用层统一校验。"""
        if repair:
            return {
                "text": {
                    "format": {
                        "type": "json_schema",
                        "name": name,
                        "strict": True,
                        "schema": {**schema, "type": "object"},
                    }
                }
            }
        return {"text": {"format": {"type": "json_object"}}} if self.supports_json_object and not allow_tools else {}


@dataclass(frozen=True)
class ImageGenRequest:
    prompt: str
    n: int = 1
    size: str | None = None
    aspect_ratio: str | None = None
    reference_image: str | None = None
    secondary_reference_image: str | None = None  # 仅 supports_multiple_reference_images 的供应商消费
    environment_reference_image: str | None = None
    composition_reference_image: str | None = None
    image_edit: bool = False  # True 以 reference_image 为底图增量编辑（画布贴近参考图）；False 参考图仅作身份条件，画布服从 size/aspect_ratio
    response_format: Literal["b64", "url"] = "b64"
    background: Literal["transparent"] | None = (
        None  # transparent 请求原生透明 PNG，仅发给 supports_transparent_background 链；None 不加字段
    )
    resolution: str | None = None
    exact_size: bool = False  # 按模型能力冻结的像素尺寸，跳过通用画幅表映射
    noise_seeds: tuple[int, ...] = ()
    recompose_pose: bool = False  # 身份已合格的姿势纠偏可降低造型参考的空间约束
    composition_goal: str | None = None  # 有头像与当前全身造型时，按目标先安排活动再恢复身份细节
    pose_goal: str | None = None  # 本次出镜活动，供本地模型安排人物、关注对象与机位
    independent_layout: bool = False  # 首次日常出镜用按活动画出的新构图作为身份还原的画布

    @property
    def context_reference_image(self) -> str | None:
        return self.composition_reference_image or self.environment_reference_image


@dataclass(frozen=True)
class ImageAsset:
    b64: str | None = None
    url: str | None = None
    mime: str = "image/png"


@dataclass(frozen=True)
class ImageGenResult:
    images: list[ImageAsset]


class ImageGenProvider(BaseProvider):
    service_type: ServiceType = ServiceType.image_gen

    max_images_per_request: ClassVar[int | None] = None  # 单次原生请求输出上限；None 表示适配器完整透传 n
    max_prompt_chars: ClassVar[int | None] = None  # 提示词字符上限；放不下的请求在链上跳过该供应商，None 表示不限

    supports_reference_image: ClassVar[bool] = (
        False  # 原生消费 reference_image（图生图）；False 则对参考图请求跳过，避免图→文→图
    )
    supports_environment_reference_image: ClassVar[bool] = False  # 能按文字将参考图仅用于环境与构图
    supports_multiple_reference_images: ClassVar[bool] = (
        False  # 同时消费 secondary_reference_image；False 时调用链会过滤掉
    )
    supports_image_edit: ClassVar[bool] = (
        False  # 以 reference_image 为编辑底图的真图像编辑（保留未提及区域）；弱参考条件化不算
    )
    # True 须已完成 background="transparent" 参数映射且配置模型经真实调用验证返回带 Alpha 的图像
    supports_transparent_background: ClassVar[bool] = False

    @abstractmethod
    async def generate(self, req: ImageGenRequest) -> ImageGenResult: ...


@dataclass(frozen=True)
class VideoGenRequest:
    prompt: str
    duration: int = 6
    resolution: str = "768P"
    first_frame_image: str | None = None
    last_frame_image: str | None = None
    reference_images: tuple[str, ...] = ()
    reference_videos: tuple[str, ...] = ()
    aspect_ratio: str | None = None
    noise_seed: int | None = None
    first_frame_motion: str | None = None  # 多参考先合成首帧时，视频节点仅消费运动要求
    opening_frame_prompt: str | None = None  # 开场图消费场景与参考职责，不带视频的时序指令
    opening_composition_goal: str | None = None  # 本地姿势纠偏的单幅开场，交给头像和造型构图流程
    fixed_ambient_scene: bool = False  # 原目标要求锁定机位和静物布局，仅环境细节流动
    steady_loop: bool = False  # 仅在固定机位、段内可重复经过同一姿态的循环中使用开场导引
    observed_hold_images: tuple[str, str] | None = None  # 原片已拍到的起始姿势和动作到位姿势
    pose_goal: str | None = None  # 出镜视频的活动，合成开场时只取起始瞬间
    compose_activity_opening: bool = False  # 匹配的身体与造型可按完整活动提取开场，再校准面容
    face_guide_frames: tuple[int, ...] = ()  # 原表演的实际帧序号
    face_stage: Literal["anchors", "motion"] | None = None
    face_repair_observation: str | None = None  # 上一版有依据的面部缺陷，仅用于同一角色的纠偏


@dataclass(frozen=True)
class VideoReferenceMetadata:
    size_bytes: int
    extension: str
    video_codec: str
    audio_codecs: tuple[str, ...]
    duration_seconds: float
    width: int
    height: int
    display_width: int
    display_height: int
    fps: float


VideoJobState = Literal["queued", "processing", "succeeded", "failed", "unavailable"]


@dataclass(frozen=True)
class VideoJobStatus:
    task_id: str
    status: VideoJobState
    download_url: str | None = None  # succeeded 时供应商给出的成品下载地址
    error: str | None = None


class VideoGenProvider(BaseProvider):
    service_type: ServiceType = ServiceType.video_gen

    durations: tuple[int, ...] = ()
    resolutions: tuple[str, ...] = ()  # 含工具可选档位，提交时映射到原生分辨率。
    supports_first_frame: bool = False  # 支持 first_frame_image 图生视频；False 时带首帧的请求跳过该供应商
    supports_loop_frames: bool = False
    supports_reference_images: bool = False  # 身份参考模式；普通出镜视频据此筛选，动作视频另走首帧模式
    max_reference_images: ClassVar[int | None] = None  # None 表示由适配器自行接受任意数量
    supports_reference_videos: bool = False
    max_reference_videos: ClassVar[int | None] = None
    supports_adaptive_aspect_ratio: bool = False  # 图生视频可直接沿用输入图画幅；请求不指定 aspect_ratio
    aspect_ratios: tuple[str, ...] = ("16:9",)  # 非 adaptive 模式按此顺序选择裁切保留面积最大的画幅
    adaptive_aspect_ratio_range: tuple[float, float] | None = None
    first_frame_size_range: tuple[int, int] | None = None  # 首帧每条边的最小及最大像素；确认前等比适配

    def supports_reference_image_count(self, count: int) -> bool:
        return self.supports_reference_images and (
            self.max_reference_images is None or count <= self.max_reference_images
        )

    def supports_reference_video_count(self, count: int) -> bool:
        return self.supports_reference_videos and (
            self.max_reference_videos is None or count <= self.max_reference_videos
        )

    async def reference_video_ready(self) -> bool:
        return self.supports_reference_videos

    async def steady_loop_frame_count(self, duration: int) -> int | None:
        """采用固定机位导引时交付的原生帧数。未提供此流程时返回空值。"""
        return None

    def native_resolution(self, resolution: str) -> str | None:
        """把输入档位映射为供应商原生档位，用于提交及模式上限检查。"""
        return next((value for value in self.resolutions if value.lower() == resolution.lower()), None)

    def available_resolutions(
        self,
        *,
        duration: int,
        first_frame: bool = False,
        last_frame: bool = False,
        reference_images: bool = False,
        reference_videos: bool = False,
        include_upscaled: bool = False,
    ) -> tuple[str, ...]:
        """规划和提交共用输入限制，默认只列原生档位。"""
        if (
            type(duration) is not int
            or duration not in self.durations
            or self._reject_reference_media(
                first_frame=first_frame,
                last_frame=last_frame,
                reference_images=reference_images,
                reference_videos=reference_videos,
            )
        ):
            return ()
        return self._mode_resolutions(
            last_frame=last_frame, reference_images=reference_images, include_upscaled=include_upscaled
        )

    def _mode_resolutions(self, *, last_frame: bool, reference_images: bool, include_upscaled: bool) -> tuple[str, ...]:
        return self.resolutions

    def resolution_size(self, resolution: str, aspect_ratio: str) -> tuple[int, int]:
        """按原生 P 档短边计算规划尺寸；供应商对齐后的实际尺寸须探测成品。"""
        native = self.native_resolution(resolution)
        if native is None or not native.lower().endswith("p") or not native[:-1].isdigit():
            raise ValueError(f"{self.provider_name} has no nominal size for resolution {resolution!r}")
        return self._nominal_resolution_size(int(native[:-1]), aspect_ratio)

    @staticmethod
    def _nominal_resolution_size(
        short_edge: int, aspect_ratio: str, *, max_pixels: int | None = None
    ) -> tuple[int, int]:
        width, height = (float(value) for value in aspect_ratio.split(":"))
        if not all(math.isfinite(value) and value > 0 for value in (width, height)):
            raise ValueError(f"Invalid video aspect ratio {aspect_ratio!r}")
        scale = short_edge / min(width, height)
        if max_pixels is not None:
            scale = min(scale, math.sqrt(max_pixels / (width * height)))
        return max(1, round(width * scale)), max(1, round(height * scale))

    def validate_reference_video(self, metadata: VideoReferenceMetadata) -> None:
        if not self.supports_reference_videos:
            raise ProviderError(f"{self.provider_name} does not support reference videos", status_code=400)

    def _reject_reference_media(
        self,
        *,
        first_frame: bool = False,
        last_frame: bool = False,
        reference_images: bool = False,
        reference_videos: bool = False,
    ) -> str | None:
        if first_frame and not self.supports_first_frame:
            return f"{self.provider_name} does not support a first frame"
        if last_frame and not self.supports_loop_frames:
            return f"{self.provider_name} does not support a last frame"
        if reference_images and not self.supports_reference_images:
            return f"{self.provider_name} does not support reference images"
        if reference_videos and not self.supports_reference_videos:
            return f"{self.provider_name} does not support reference videos"
        if (reference_images or reference_videos) and (first_frame or last_frame):
            return f"{self.provider_name} reference media cannot be mixed with first/last frames"
        return None

    def validate_request(self, req: VideoGenRequest) -> None:
        reason = self._reject_reference_media(
            first_frame=bool(req.first_frame_image),
            last_frame=bool(req.last_frame_image),
            reference_images=bool(req.reference_images),
            reference_videos=bool(req.reference_videos),
        )
        if reason:
            raise ProviderError(reason, status_code=400)
        if req.reference_images and not self.supports_reference_image_count(len(req.reference_images)):
            raise ProviderError(
                f"{self.provider_name} accepts at most {self.max_reference_images} reference images", status_code=400
            )
        if req.reference_videos and not self.supports_reference_video_count(len(req.reference_videos)):
            raise ProviderError(
                f"{self.provider_name} accepts at most {self.max_reference_videos} reference videos", status_code=400
            )
        if type(req.duration) is not int or req.duration not in self.durations:
            raise ProviderError(
                f"{self.config.model} requires an integer duration in {self.durations}", status_code=400
            )

    @abstractmethod
    async def submit(self, req: VideoGenRequest) -> VideoJobStatus: ...

    @abstractmethod
    async def poll(self, task_id: str) -> VideoJobStatus: ...

    async def cancel(self, task_id: str) -> Literal["cancelled", "finished", "not_cancellable", "unsupported"]:
        """确认撤销、删除或任务已不存在时返回 cancelled。其他状态由调用方继续查询。"""
        return "unsupported"


@dataclass(frozen=True)
class TTSResult:
    audio: bytes
    mime: str
    voice: str = ""

    @classmethod
    def from_audio(cls, audio: bytes, voice: str) -> "TTSResult":
        """按实际文件识别格式，防止将 HTTP 200 的错误页作为语音交付。"""
        try:
            parsed = File(BytesIO(audio))
        except MutagenError as exc:
            raise ProviderError("TTS returned invalid audio", status_code=422) from exc
        if parsed is None or not parsed.mime or not parsed.mime[0].startswith("audio/"):
            raise ProviderError("TTS returned unrecognized audio", status_code=422)
        mime = "audio/mpeg" if parsed.mime[0] == "audio/mp3" else parsed.mime[0]
        return cls(audio, mime, voice)


@dataclass(frozen=True)
class VoiceReferenceAudio:
    audio: bytes
    mime: str


@dataclass(frozen=True)
class VoiceDesignResult:
    voice_id: str
    trial_audio: bytes
    trial_audio_mime: str
    provider: str


@dataclass(frozen=True, slots=True)
class TTSStreamChunk:
    """流式合成的一段音频；audio 只包含当前分片，不代表完整成品。"""

    audio: bytes
    mime: str
    final: bool = False
    voice: str = ""


class TTSProvider(BaseProvider):
    service_type: ServiceType = ServiceType.tts

    VOICE_CATALOG: ClassVar[tuple[VoiceEntry, ...]] = ()
    BUILTIN_VOICE_MODEL: ClassVar[str | None] = None

    VOICE_DESIGN_GUIDE: ClassVar[str | None] = None  # None 不支持音色设计；非空字符串表示支持并作为面向用户的撰写指引
    VOICE_DESIGN_MODEL: ClassVar[str | None] = None  # 需要特定模型的音色设计；None 表示没有额外模型限制
    VOICE_CLONE_MODEL: ClassVar[str | None] = None  # 非空表示支持参考音频克隆，并限定所需模型
    # 默认关闭：只有真实支持增量音频并完成音色/演绎验证的适配器才能打开。
    supports_streaming: ClassVar[bool] = False

    @classmethod
    def supports_streaming_config(cls, _config: ProviderConfig) -> bool:
        return cls.supports_streaming

    @abstractmethod
    async def synthesize(self, text: str, *, voice: str, speech_style: SpeechStyle | None) -> TTSResult: ...

    def synthesize_stream(
        self,
        text: str,
        *,
        voice: str,
        speech_style: SpeechStyle | None,
        design_prompt: str = "",
        reference_audio: VoiceReferenceAudio | None = None,
    ) -> AsyncGenerator[TTSStreamChunk]:
        """增量合成音频；默认显式拒绝，避免把整段接口伪装成流式能力。"""
        raise ProviderCapabilityError(f"{self.provider_name} does not support streaming TTS")

    async def design_voice(self, prompt: str, *, preview_text: str) -> VoiceDesignResult:
        raise NotImplementedError(f"{self.provider_name} does not support voice design")

    async def synthesize_designed(
        self, text: str, *, prompt: str, voice: str, speech_style: SpeechStyle | None
    ) -> TTSResult:
        if not voice:
            raise ValueError("Designed voice requires its registered voice ID")
        return await self.synthesize(text, voice=voice, speech_style=speech_style)

    async def synthesize_with_reference(
        self, text: str, *, reference_audio: VoiceReferenceAudio, speech_style: SpeechStyle | None
    ) -> TTSResult:
        raise NotImplementedError(f"{self.provider_name} does not support voice cloning")


@dataclass(frozen=True)
class STTResult:
    text: str


@dataclass(frozen=True, slots=True)
class STTStreamEvent:
    """流式识别事件；text 是截至当前的完整假设，不是增量差分。"""

    text: str
    final: bool = False
    language: str | None = None
    confidence: float | None = None
    sentence_id: int | None = None


class STTProvider(BaseProvider):
    service_type: ServiceType = ServiceType.stt
    # 默认关闭：整段 multipart/chat 适配器不得被误用于通话实时路径。
    supports_streaming: ClassVar[bool] = False

    @classmethod
    def supports_streaming_config(cls, _config: ProviderConfig) -> bool:
        return cls.supports_streaming

    @abstractmethod
    async def transcribe(self, audio: bytes, *, mime_type: str = "audio/wav", language: str = "auto") -> STTResult: ...

    def transcribe_stream(
        self,
        audio: AsyncIterable[bytes],
        *,
        mime_type: str = "audio/pcm;rate=24000",
        language: str = "auto",
    ) -> AsyncGenerator[STTStreamEvent]:
        """持续接收音频并报告临时/最终识别；默认显式拒绝整段适配器。"""
        raise ProviderCapabilityError(f"{self.provider_name} does not support streaming STT")


class EmbeddingProvider(BaseProvider):
    service_type: ServiceType = ServiceType.embedding

    @abstractmethod
    async def embed(self, texts: list[str], *, purpose: str = "db") -> list[list[float]]:
        """部分供应商按入库（db）和查询（query）分别编码。"""


def pick_catalog_voice(voice: str, catalog: tuple[VoiceEntry, ...], *, provider: str) -> str:
    """陌生音色 ID 会被供应商拒绝，回退到本目录首项。"""
    if voice and any(v.id == voice for v in catalog):
        return voice
    chosen = catalog[0].id
    if voice:
        logger.info("tts voice substituted", extra={"provider": provider, "requested": voice, "used": chosen})
    return chosen
