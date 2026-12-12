from infrastructure.assets.asset_store import signed_companion_asset_url

from features.appearance.models import AvatarAsset, CompanionOutfit
from features.appearance.schemas import AvatarAssetResponse, OutfitResponse


def re_sign_bare_path(bare_path: str | None) -> str | None:
    """仅在响应出口签名，临时草稿使用文件接口。"""
    if not bare_path:
        return None
    if bare_path.startswith("temp-media/"):
        return f"/api/media/files/{bare_path.removeprefix('temp-media/')}"
    return signed_companion_asset_url(bare_path)


def avatar_response(asset: AvatarAsset) -> AvatarAssetResponse:
    prompt_payload = asset.prompt_json or {}
    payload = prompt_payload if isinstance(prompt_payload, dict) else {}
    return AvatarAssetResponse(
        id=asset.id,
        asset_url=re_sign_bare_path(asset.asset_url) or asset.asset_url,
        seed_fullbody_url=re_sign_bare_path(asset.seed_fullbody_url) or asset.seed_fullbody_url or "",
        is_fullbody_confirmed=asset.is_fullbody_confirmed,
        identity_revision=asset.identity_revision,
        preparation_status=asset.preparation_job.state if asset.preparation_job else None,
        preparation_error=asset.preparation_job.error if asset.preparation_job else None,
        prompt=payload.get("avatar_prompt", ""),
        status="succeeded",
    )


def outfit_response(outfit: CompanionOutfit) -> OutfitResponse:
    return OutfitResponse.model_validate(outfit, from_attributes=True).model_copy(
        update={"fullbody_url": signed_companion_asset_url(outfit.fullbody_url) or ""}
    )
