import json
import time
from collections.abc import Sequence
from functools import partial
from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncSession

from infrastructure.ai.config import AIConfig, CapabilityCard, ProviderCard
from infrastructure.ai.configuration_reader import read_user_ai_config
from infrastructure.ai.llm_debug import log_event, new_call_id, truncate_for_log
from infrastructure.ai.models import ModelModality
from infrastructure.ai.providers.base import BaseProvider, ChatProvider, EmbeddingProvider, ProviderConfig, ServiceType
from infrastructure.ai.providers.registry import (
    configured_base_url,
    model_supports_task,
    resolve,
    try_resolve,
    try_resolve_chat,
)
from infrastructure.ai.tasks import AI_TASK_BY_ID, AiTaskKey
from infrastructure.config import SETTINGS
from infrastructure.hashing import sha256_hex
from infrastructure.logger import get_logger

logger = get_logger(__name__)


def scale_temperature(provider_name: str | None, normalized: float) -> float:
    """把 [0, 1] 归一化温度按供应商换算为其原生刻度；未知名或未传供应商时回退到基类默认区间。"""
    cls = try_resolve_chat(provider_name) if provider_name else None
    return (cls or ChatProvider).scale_temperature(normalized)


class MissingLlmConfigError(Exception):
    """能力链为空时抛出；调用方按端点协议映射为 400 响应包。"""


class MissingVideoModelError(MissingLlmConfigError):
    """会话含视频附件，但能力链中没有支持视频理解的模型；与链为空区分，以便给出针对性提示。"""


def _provider_connection(service_type: ServiceType, provider: ProviderCard) -> tuple[str, str] | None:
    """读取供应商实例的有效端点与凭据。"""
    provider_type = provider.provider_type
    base_url = configured_base_url(provider_type, provider.base_url, service_type)
    adapter = try_resolve(service_type, provider_type)
    if not base_url or adapter is None or (adapter.requires_api_key and not provider.api_key):
        return None
    api_key = provider.api_key
    if provider_type == "local" and service_type in {ServiceType.image_gen, ServiceType.video_gen}:
        api_key = ""
    return base_url, api_key


def _chain_entry(
    service_type: ServiceType,
    provider: ProviderCard,
    card: CapabilityCard,
    *,
    task: AiTaskKey | None,
    config_source: str,
) -> ProviderConfig | None:
    connection = _provider_connection(service_type, provider)
    if connection is None:
        return None
    base_url, api_key = connection
    return ProviderConfig(
        base_url=base_url,
        api_key=api_key,
        model=card.model_name,
        service_type=service_type,
        provider_name=provider.provider_type,
        provider_id=provider.id,
        model_card_id=card.id,
        context_window=card.context_window,
        max_output_tokens=card.max_output_tokens,
        input_modalities=card.input_modalities,
        output_modalities=card.output_modalities,
        task=task,
        config_source=config_source,
    )


def _chain_from_ai_config(
    config: AIConfig,
    service_type: ServiceType,
    system: AIConfig | None = None,
    *,
    card_ids: Sequence[UUID] | None = None,
    task: AiTaskKey | None,
    config_source: str,
) -> list[ProviderConfig]:
    models: list[tuple[CapabilityCard, AIConfig]] = []
    if card_ids is None:
        models = [(card, config) for card in getattr(config.capabilities, service_type)]
    else:
        remaining = set(card_ids)
        by_id: dict[UUID, tuple[CapabilityCard, AIConfig]] = {}
        for owner in (config, system):
            if owner is None or not remaining:
                break
            for card in getattr(owner.capabilities, service_type):
                if card.id in remaining:
                    by_id[card.id] = (card, owner)
                    remaining.remove(card.id)
                    if not remaining:
                        break
        if remaining:
            missing = next(model_id for model_id in card_ids if model_id in remaining)
            raise MissingLlmConfigError(f"任务引用的模型卡片无效：{missing}")
        models = [by_id[model_id] for model_id in card_ids]
    # 向量先选模型再核对凭据；首张失效不能改用另一向量空间。
    if service_type == ServiceType.embedding:
        models = models[:1]
    result: list[ProviderConfig] = []
    for card, owner in models:
        provider = owner.find_provider(card.provider_id, system if owner is config else None)
        if provider is None:
            raise MissingLlmConfigError(f"模型引用的供应商不存在：{card.provider_id}")
        entry = _chain_entry(service_type, provider, card, task=task, config_source=config_source)
        if entry is not None:
            result.append(entry)
    return result


async def resolve_provider_chain(
    db: AsyncSession | None,
    user_id: int | None,
    service_type: str,
    *,
    task: AiTaskKey,
    required_modalities: frozenset[ModelModality] | None = None,
) -> list[ProviderConfig]:
    service = ServiceType(service_type)
    if service.value not in AI_TASK_BY_ID[task].services:
        raise ValueError(f"AI task {task.value!r} does not use {service.value!r}")
    user_ai = await read_user_ai_config(db, user_id)
    system_ai = SETTINGS.ai_config
    user_task = user_ai.tasks.get(task)
    system_task = system_ai.tasks.get(task)
    user_policy = user_task.chains.get(service.value) if user_task is not None else None
    system_policy = system_task.chains.get(service.value) if system_task is not None else None
    if user_policy is not None and user_policy.chain:
        owner, card_ids, source = user_ai, user_policy.chain, "user_task"
    elif system_policy is not None and system_policy.chain:
        owner, card_ids, source = system_ai, system_policy.chain, "system_task"
    elif getattr(user_ai.capabilities, service):
        owner, card_ids, source = user_ai, None, "user_default"
    else:
        owner, card_ids, source = system_ai, None, "system_default"
    chain = _chain_from_ai_config(
        owner, service, system_ai if owner is user_ai else None, card_ids=card_ids, task=task, config_source=source
    )
    return [
        config
        for config in chain
        if model_supports_task(
            config.provider_name,
            service,
            task=task,
            model_name=config.model,
            required_modalities=required_modalities,
            input_modalities=config.input_modalities,
            output_modalities=config.output_modalities,
        )
    ]


async def resolve_vision_chain(
    db: AsyncSession | None, user_id: int | None, *, task: AiTaskKey
) -> list[ProviderConfig]:
    return await resolve_provider_chain(
        db,
        user_id,
        ServiceType.llm,
        task=task,
        required_modalities=frozenset({ModelModality.text, ModelModality.image}),
    )


def build_provider[P: BaseProvider](config: ProviderConfig, provider_type: type[P]) -> P:
    """构造供应商并核对其能力类型；注册表与能力类型不符时明确失败。"""
    provider = resolve(config.service_type, config.provider_name)(config)
    if not isinstance(provider, provider_type):
        raise LookupError(f"provider {config.provider_name!r} is not a {provider_type.__name__}")
    return provider


async def resolve_embedding_provider(db: AsyncSession, user_id: int) -> EmbeddingProvider | None:
    """认知、生活和日记共用的向量供应商；未配置或解析失败时退回关键词召回。"""
    try:
        chain = await resolve_provider_chain(db, user_id, ServiceType.embedding, task=AiTaskKey.memory_embedding)
        return build_provider(chain[0], EmbeddingProvider) if chain else None
    except Exception:
        logger.warning(
            "embedding provider resolution failed; falling back to keyword retrieval",
            extra={"user_id": user_id},
            exc_info=True,
        )
        return None


def embedding_model_key(config: ProviderConfig) -> str:
    """端点或模型变化产生新的向量空间；密钥轮换不改变空间。"""
    identity = (config.provider_name, config.base_url.rstrip("/"), config.model)
    return sha256_hex(json.dumps(identity, ensure_ascii=True))


async def _embed(
    texts: list[str], provider: EmbeddingProvider | None, *, user_id: int | None, purpose: str
) -> list[list[float]] | None:
    """调用 embedding 并记调试日志；未配置或失败时返回 None。"""
    started = time.monotonic()
    log = partial(
        log_event,
        call_id=new_call_id(),
        service="embedding",
        provider=provider.provider_name if provider else "(none)",
        model=provider.config.model if provider else "(none)",
        call_site=__name__,
        user_id=user_id,
    )
    log(
        phase="request",
        text_preview=truncate_for_log(texts[0])[0] if SETTINGS.llm_debug_logging else None,
        num_texts=len(texts),
    )
    if provider is None:
        log(phase="response", status="skipped", reason="no_provider", latency_ms=0)
        return None
    try:
        vectors = await provider.embed(texts, purpose=purpose)
    except Exception as exc:
        # 记忆随即降级为关键词召回；只记供应商与错误类别，不记输入文本
        logger.warning(
            "embedding failed; memory falls back to keyword recall",
            extra={
                "provider": provider.provider_name,
                "model": provider.config.model,
                "error_type": type(exc).__name__,
                "status_code": getattr(exc, "status_code", None),
            },
        )
        log(
            phase="response",
            status="error",
            latency_ms=int((time.monotonic() - started) * 1000),
            error={"type": type(exc).__name__, "message": str(exc)[:500]},
        )
        return None
    log(
        phase="response",
        status="success",
        latency_ms=int((time.monotonic() - started) * 1000),
        vector_dim=len(vectors[0]) if vectors else 0,
        num_vectors=len(vectors),
    )
    return vectors


async def generate_embedding(
    text: str, provider: EmbeddingProvider | None, *, user_id: int | None = None, purpose: str = "db"
) -> list[float] | None:
    """为单段文本生成 embedding 向量；未配置或失败时返回 None。purpose 见 EmbeddingProvider.embed。"""
    if not text or not text.strip():
        return None
    vectors = await _embed([text], provider, user_id=user_id, purpose=purpose)
    return vectors[0] if vectors else None


async def generate_embeddings(
    texts: list[str], provider: EmbeddingProvider | None, *, user_id: int | None = None
) -> list[list[float]] | None:
    """为多段文本生成 embedding 向量列表。"""
    if not texts:
        return []
    return await _embed(texts, provider, user_id=user_id, purpose="db")


async def resolve_video_poll_config(
    db: AsyncSession,
    user_id: int | None,
    *,
    provider_name: str,
    base_url: str,
    credential_fingerprint: str,
    model_card_id: UUID,
    model: str,
) -> ProviderConfig | None:
    """在账户可用的配置中匹配远端任务的原连接。"""
    user_ai = await read_user_ai_config(db, user_id)
    for provider in (*user_ai.providers, *SETTINGS.ai_config.providers):
        if provider.provider_type != provider_name:
            continue
        connection = _provider_connection(ServiceType.video_gen, provider)
        if connection is None:
            continue
        endpoint, api_key = connection
        if endpoint == base_url and sha256_hex(api_key) == credential_fingerprint:
            return ProviderConfig(
                base_url=endpoint,
                api_key=api_key,
                model=model,
                service_type=ServiceType.video_gen,
                provider_name=provider_name,
                provider_id=provider.id,
                model_card_id=model_card_id,
                output_modalities=frozenset({ModelModality.video}),
                config_source="frozen_provider",
            )
    return None
