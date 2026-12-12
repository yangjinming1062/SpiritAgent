from infrastructure.ai.config import (
    CAPABILITY_SERVICES,
    AIConfig,
    AIConfigPublic,
    AIConfigUpdate,
    ProviderCard,
    ProviderCardPublic,
    ProviderCardUpdate,
)
from infrastructure.ai.providers.registry import model_supports_task, providers_supporting
from infrastructure.ai.tasks import AI_TASK_BY_ID
from pydantic import ValidationError


def validate_ai_config(config: AIConfig, system: AIConfig | None = None) -> None:
    """校验当前作用域的引用与适配器能力；系统卡片始终从系统信息库解析。"""
    providers = {card.id: card for card in config.providers}
    models = {card.id: (service, card) for service, card in config.models()}
    system_providers = {card.id: card for card in system.providers} if system is not None else {}
    system_models = {card.id: (service, card) for service, card in system.models()} if system is not None else {}
    if (providers.keys() | models.keys()) & (system_providers.keys() | system_models.keys()):
        raise ValueError("用户配置的 ID 不能覆盖系统供应商或模型卡片")
    providers.update(system_providers)

    supported = {service: set(providers_supporting(service)) for service in CAPABILITY_SERVICES}
    registered = set().union(*supported.values())
    for provider in config.providers:
        if provider.provider_type not in registered:
            raise ValueError(f"供应商 {provider.name} 的类型未注册：{provider.provider_type}")
    for service, card in config.models():
        provider = providers.get(card.provider_id)
        if provider is None:
            raise ValueError(f"{service} 模型 {card.model_name} 引用的供应商不存在：{card.provider_id}")
        if provider.provider_type not in supported[service]:
            raise ValueError(f"模型 {card.model_name} 的供应商不支持 {service} 能力")
    for task, value in config.tasks.items():
        definition = AI_TASK_BY_ID[task]
        for service, policy in value.chains.items():
            if service not in definition.services:
                raise ValueError(f"任务 {definition.label} 不支持 {service} 能力")
            for model_id in policy.chain:
                owned = models.get(model_id)
                model = owned or system_models.get(model_id)
                if model is None:
                    raise ValueError(f"任务 {definition.label} 引用的模型卡片不存在：{model_id}")
                model_service, card = model
                if model_service != service:
                    raise ValueError(f"任务 {definition.label} 的 {service} 链只能引用 {service} 模型卡片")
                provider = (providers if owned else system_providers).get(card.provider_id)
                if provider is None or not model_supports_task(
                    provider.provider_type,
                    service,
                    task=task,
                    model_name=card.model_name,
                    input_modalities=card.input_modalities,
                    output_modalities=card.output_modalities,
                ):
                    raise ValueError(f"模型 {card.model_name} 不支持任务 {definition.label} 的 {service} 能力")


def prepare_ai_config(update: AIConfigUpdate, previous: AIConfig | None, system: AIConfig | None = None) -> AIConfig:
    """按稳定 ID 保留密钥，整批校验后返回候选配置；错误不回显配置值。"""
    saved = {card.id: card for card in previous.providers} if previous is not None else {}
    providers = [prepare_provider_card(card, saved.get(card.id)) for card in update.providers]
    try:
        config = AIConfig(providers=providers, capabilities=update.capabilities, tasks=update.tasks)
    except ValidationError as exc:
        reasons = "；".join(error["msg"].removeprefix("Value error, ") for error in exc.errors())
        raise ValueError(f"AI 卡片配置无效：{reasons}") from exc
    validate_ai_config(config, system)
    return config


def prepare_provider_card(update: ProviderCardUpdate, previous: ProviderCard | None) -> ProviderCard:
    if previous is not None and previous.provider_type != update.provider_type:
        raise ValueError("供应商类型不能修改，请创建新的供应商条目")
    return ProviderCard(
        id=update.id,
        name=update.name,
        provider_type=update.provider_type,
        base_url=update.base_url,
        api_key="" if update.clear_api_key else update.api_key or (previous.api_key if previous else ""),
    )


def public_ai_config(config: AIConfig) -> AIConfigPublic:
    return AIConfigPublic(
        providers=[
            ProviderCardPublic(
                id=card.id,
                name=card.name,
                provider_type=card.provider_type,
                base_url=card.base_url,
                api_key_set=bool(card.api_key),
            )
            for card in config.providers
        ],
        capabilities=config.capabilities,
        tasks=config.tasks,
    )
