"""陪伴会话的衣柜查询、画面取材和制作受理。"""

import hashlib
import json
from dataclasses import dataclass, field

from features.appearance.outfit_jobs import (
    OutfitCreation,
    OutfitImageReference,
    create_outfit_job,
    read_outfit_creation,
)
from features.appearance.outfit_service import observe_outfit_image
from features.appearance.queries import outfit_asset_available, ready_outfit_snapshot, search_outfit_snapshots
from features.appearance.query_contracts import OutfitSnapshot
from features.life.schemas import LifeStepRequest
from features.media.image_jobs import image_job_view
from features.media.turn_state import MediaTurnState
from features.visuals.outfit_transition import read_outfit_selection, wear_outfit_from_chat
from features.visuals.queries import actual_presentation_snapshot
from features.visuals.schemas import DisplayedOutfit
from infrastructure.assets.asset_store import normalize_asset_reference
from infrastructure.database import SESSION_LOCAL
from infrastructure.library_visibility import library_work
from infrastructure.request_errors import RequestError
from sqlalchemy.ext.asyncio import AsyncSession

_PAGE_SIZE = 20


@dataclass
class OutfitTurnState:
    next_cursor: int | None = None
    catalog_checked: bool = False
    catalog_seen: bool = False
    observations: dict[str, str] = field(default_factory=dict)

    def record_catalog_page(self, cursor: int | None, next_cursor: int | None) -> None:
        if cursor is None or cursor == self.next_cursor:
            self.next_cursor = next_cursor
            self.catalog_checked = next_cursor is None


def _outfit_summary(outfit: OutfitSnapshot) -> dict[str, str | None]:
    return {
        "id": str(outfit.id),
        "name": outfit.name,
        "description": outfit.description,
        "description_status": outfit.description_status,
    }


def _presentation_ref(outfit: DisplayedOutfit) -> str:
    return hashlib.sha256(outfit.path.encode()).hexdigest()


async def _saved_displayed_outfit(db: AsyncSession, user_id: int, outfit: DisplayedOutfit) -> OutfitSnapshot | None:
    if outfit.material is None or outfit.material.material_id is None:
        return None
    saved = await ready_outfit_snapshot(db, user_id, outfit.material.material_id)
    return saved if saved and saved.fullbody_url == outfit.material.path else None


async def list_chat_outfits(user_id: int, turn: OutfitTurnState, *, query: str, cursor: int | None) -> dict:
    displayed = (await actual_presentation_snapshot(user_id)).displayed_outfit
    keywords = [query.strip()] if query.strip() else []
    with library_work(None):
        async with SESSION_LOCAL() as db:
            items, more = await search_outfit_snapshots(db, user_id, keywords, cursor=cursor, limit=_PAGE_SIZE)
            current, revision = await read_outfit_selection(db, user_id)
    next_cursor = items[-1].id if more else None
    if not keywords:
        turn.record_catalog_page(cursor, next_cursor)
    return {
        "outfits": [_outfit_summary(item) for item in items if outfit_asset_available(item.fullbody_url)],
        "next_cursor": str(next_cursor) if next_cursor is not None else None,
        "filtered": bool(keywords),
        "wardrobe_revision": revision,
        "current": {
            "name": current.name,
            "description": current.description,
            "outfit_id": str(current.material_id),
        }
        if current is not None
        else None,
        "presentation": {
            "description": displayed.description,
            "presentation_ref": _presentation_ref(displayed),
        }
        if displayed is not None
        else None,
    }


async def wear_chat_outfit(user_id: int, outfit_id: int, *, expected_revision: int) -> dict[str, str]:
    current = await wear_outfit_from_chat(user_id, outfit_id, expected_revision=expected_revision)
    return {"state": "wearing", "outfit_id": str(outfit_id), "name": current.name}


async def _resolve_displayed_outfit(user_id: int, presentation_ref: str) -> DisplayedOutfit:
    displayed = (await actual_presentation_snapshot(user_id)).displayed_outfit
    if displayed is None or _presentation_ref(displayed) != presentation_ref:
        raise ValueError("当前呈现已变化或无法核实，请重新查询着装")
    return displayed


async def _delivered_self_image(user_id: int, media_turn: MediaTurnState, media_id: str) -> str:
    artifact = media_turn.artifacts.get(media_id)
    if artifact and artifact.type == "image" and artifact.job_id is not None and media_turn.user_id == user_id:
        try:
            job = await image_job_view(user_id, artifact.job_id)
        except RequestError:
            job = None
        if (
            job
            and job.session_id == media_turn.session_id
            and job.image_request
            and job.image_request.subject == "self"
        ):
            for slot in job.slots:
                if (
                    slot.media_id == media_id
                    and slot.delivered
                    and slot.status == "ready"
                    and media_id in job.bindings
                    and (path := normalize_asset_reference(slot.url))
                ):
                    return path
    raise ValueError("请引用当前会话中已有的、已交付的本人出镜图片")


async def inspect_chat_outfit(
    user_id: int,
    turn: OutfitTurnState,
    media_turn: MediaTurnState,
    *,
    outfit_id: int | None = None,
    presentation_ref: str | None = None,
    media_id: str | None = None,
) -> dict:
    if outfit_id is not None:
        async with SESSION_LOCAL() as db:
            saved = await ready_outfit_snapshot(db, user_id, outfit_id)
        if saved is None:
            raise ValueError("找不到已入柜的对应造型")
        path = saved.fullbody_url
        result = {"outfit": _outfit_summary(saved)}
    elif presentation_ref:
        path = (await _resolve_displayed_outfit(user_id, presentation_ref)).path
        result = {"presentation_ref": presentation_ref}
    elif media_id:
        path = await _delivered_self_image(user_id, media_turn, media_id)
        result = {"media_id": media_id}
    else:
        raise ValueError("请选择一件造型或一张可核实的画面")
    if path not in turn.observations:
        turn.observations[path] = await observe_outfit_image(user_id, path)
    return {**result, "visible_outfit_description": turn.observations[path]}


def outfit_job_result(job: OutfitCreation) -> dict[str, str | None]:
    result = {
        "job_id": str(job.id),
        "state": job.state,
        "stage": job.stage,
        "outfit_id": str(job.outfit_id) if job.outfit_id is not None else None,
        "error": job.error,
    }
    if job.state in ("queued", "running"):
        result["delivery"] = "目前还没有已入柜的成品。质检通过后自动入柜，这项制作没有安排聊天提醒。"
    return result


async def create_chat_outfit(
    user_id: int,
    turn: OutfitTurnState,
    media_turn: MediaTurnState,
    *,
    description: str | None,
    presentation_ref: str | None,
    media_id: str | None,
) -> dict:
    request_digest = hashlib.sha256(
        json.dumps(
            [media_turn.session_id, media_turn.request_scope, description, presentation_ref, media_id],
            ensure_ascii=False,
        ).encode()
    ).hexdigest()
    request_key = f"life:outfit:{request_digest}"
    if existing := await read_outfit_creation(user_id, request_id=request_key):
        return outfit_job_result(existing)
    path = None
    if presentation_ref:
        displayed = await _resolve_displayed_outfit(user_id, presentation_ref)
        async with SESSION_LOCAL() as db:
            saved = await _saved_displayed_outfit(db, user_id, displayed)
        if saved:
            return {"state": "existing", "outfit_id": str(saved.id), "name": saved.name}
        path = displayed.path
    elif media_id:
        path = await _delivered_self_image(user_id, media_turn, media_id)
    if not turn.catalog_seen:
        catalog = await list_chat_outfits(user_id, turn, query="", cursor=turn.next_cursor)
        return {"state": "catalog_required", "catalog": catalog}
    job = await create_outfit_job(
        user_id,
        description or "",
        LifeStepRequest(
            idempotency_key=request_key,
            kind="outfit.create",
            description=description or "保留所选画面中的造型",
        ),
        from_chat=True,
        reference=OutfitImageReference(path, turn.observations.get(path)) if path else None,
    )
    return outfit_job_result(job)
