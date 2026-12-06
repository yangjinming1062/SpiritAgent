"""同一业务任务的生活步骤与事项批量结算。"""

from collections.abc import Sequence
from copy import deepcopy
from typing import Any

from infrastructure.api_ids import parse_resource_id
from infrastructure.text import utc_now
from runtime.events.emit import emit_ws_event
from sqlalchemy import BigInteger, and_, case, cast, column, inspect, literal, select, update, values
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import flag_dirty, set_committed_value
from sqlalchemy.sql.selectable import CTE

from .episode_media import EpisodeOriginalAsset, add_original_episode_media, episode_asset_ids
from .models import LifeActionAdmission, LifeEpisodeMedia, LifeEvent, LifePursuit, LifeStep
from .queries import result_reference
from .schemas import TERMINAL_STEP_STATES, LifeEventInput
from .service import (
    LifeInputError,
    LifeStateConflictError,
    _record_event_batch,
    clear_activity_step,
    get_or_create_state,
    result_values,
    set_step_activity,
)

_LIFE_RESULT_FIELDS = {
    "content.read": "reading_step_id",
    "visual.generate": "visual_version_id",
    "outfit.create": "outfit_id",
    "scene.create": "scene_id",
    "action.design": "action_id",
}


def _changes_cte(
    model: type[LifeStep] | type[LifePursuit], user_id: int, changes: dict[int, dict[str, Any]], name: str
) -> CTE:
    fields = tuple(next(iter(changes.values())))
    data = values(
        column("row_id", BigInteger()),
        *(column(key, model.__table__.c[key].type) for key in fields),
        name=f"{name}_values",
    ).data(
        [
            (
                identifier,
                *(cast(None, model.__table__.c[key].type) if change[key] is None else change[key] for key in fields),
            )
            for identifier, change in changes.items()
        ]
    )
    return (
        update(model)
        .where(model.user_id == user_id, model.id == data.c.row_id)
        .values(**{key: data.c[key] for key in fields})
        .returning(model.id)
        .cte(name)
    )


async def settle_business_steps(
    db: AsyncSession,
    user_id: int,
    *,
    kind: str,
    business_ref: dict,
    state: str,
    result_ref: dict | None = None,
    error: str | None = None,
    failure_code: str | None = None,
    progress: str | None = None,
    next_step: str | None = None,
    additional_events: Sequence[LifeEventInput] = (),
    original_media: EpisodeOriginalAsset | None = None,
) -> int | None:
    if state != "running" and state not in TERMINAL_STEP_STATES:
        raise LifeInputError("不支持的步骤状态")
    if not any(business_ref.get(key) is not None for key in ("job_id", "step_id", "action_id")):
        raise LifeInputError("业务步骤必须关联真实任务")
    job_id = parse_resource_id(business_ref["job_id"]) if business_ref.get("job_id") is not None else None
    reference = LifeStep.job_id == job_id
    if business_ref.get("step_id") is not None:
        reference = LifeStep.id == parse_resource_id(business_ref["step_id"])
    elif business_ref.get("action_id") is not None:
        reference = LifeStep.business_action_id == parse_resource_id(business_ref["action_id"])
    life_state = await get_or_create_state(db, user_id, lock=True)
    pending = [row for row in db.dirty if isinstance(row, LifeStep | LifePursuit)]
    if pending:
        if any(inspect(row).attrs.user_id.loaded_value != user_id for row in pending):
            raise LifeStateConflictError("不能在当前账户事务提交其他账户的生活变更")
        await db.flush()
    protected = {"completed", "cancelled"} | ({"failed"} if state != "cancelled" else set())
    outcome = case((LifeStep.state.in_(protected), LifeStep.state), else_=literal(state))
    known = (
        select(LifeEvent.id)
        .where(
            LifeEvent.user_id == user_id,
            LifeEvent.step_id == LifeStep.id,
            LifeEvent.kind == literal("life.step.") + outcome,
        )
        .correlate(LifeStep)
        .exists()
    )
    query = (
        select(LifeStep, LifePursuit, known.label("known_outcome"))
        .outerjoin(LifePursuit, and_(LifePursuit.id == LifeStep.pursuit_id, LifePursuit.user_id == user_id))
        .where(LifeStep.user_id == user_id, LifeStep.kind == kind, reference)
        .order_by(LifeStep.id)
    )
    rows = list((await db.execute(query.execution_options(populate_existing=True))).all())
    if not rows and not additional_events:
        return None
    now = utc_now()
    step_changes: dict[int, dict[str, Any]] = {}
    pursuit_changes: dict[int, dict[str, Any]] = {}
    events = list(additional_events)
    step_objects = {}
    pursuit_objects = {}
    submitted_requests = set()
    result_key = _LIFE_RESULT_FIELDS.get(kind)
    for row, pursuit, known_outcome in rows:
        step_objects[row.id] = row
        if pursuit is not None:
            pursuit_objects[pursuit.id] = pursuit
        if state == "running":
            if row.state in {"completed", "cancelled"} or (
                row.state == "planned" and pursuit is not None and pursuit.status != "active"
            ):
                continue
            generation_id = business_ref.get("generation_id", row.generation_id)
            if (
                row.state == "running"
                and row.disposition == "executing"
                and row.job_id == job_id
                and row.generation_id == generation_id
            ):
                continue
            step_changes[row.id] = {
                "state": "running",
                "disposition": "executing",
                "wait_reason": "",
                "started_at": row.started_at or now,
                "finished_at": None,
                "error": None,
                "failure_code": None,
                "job_id": job_id,
                "generation_id": generation_id,
                **result_values({} if row.state == "failed" else result_reference(row)),
                "updated_at": now,
            }
            continue
        requested_failure_code = failure_code or {"failed": "execution_failed", "unknown": "result_unknown"}.get(state)
        changed = row.state not in protected and (
            row.state != state
            or result_reference(row) != (result_ref or {})
            or row.error != error
            or row.failure_code != requested_failure_code
        )
        final_state = state if changed else row.state
        finished_at = now if changed else row.finished_at
        final_result = deepcopy(result_ref or {}) if changed else result_reference(row)
        final_failure_code = requested_failure_code if changed else row.failure_code
        if changed:
            if state in {"completed", "unknown"}:
                submitted_requests.add(row.idempotency_key)
            step_changes[row.id] = {
                "state": state,
                "disposition": "done" if state == "completed" else state,
                "wait_reason": error or "",
                "finished_at": now,
                "error": error,
                "failure_code": final_failure_code,
                "narrative": None,
                **result_values(final_result),
                "updated_at": now,
            }
            if (
                pursuit is not None
                and pursuit.status == "active"
                and state in {"completed", "failed", "cancelled", "unknown"}
            ):
                current = pursuit_changes.get(
                    pursuit.id,
                    {
                        "progress": pursuit.progress,
                        "next_step": pursuit.next_step,
                        "narrative": None,
                        "updated_at": now,
                    },
                )
                if progress is not None:
                    current["progress"] = progress
                if next_step is not None:
                    current["next_step"] = next_step
                elif state == "completed":
                    current["next_step"] = ""
                pursuit_changes[pursuit.id] = current
        if finished_at is None or known_outcome:
            continue
        share_result = (
            final_state == "completed" and result_key is not None and final_result.get(result_key) is not None
        )
        events.append(
            LifeEventInput(
                event_key=f"step:{row.id}:{final_state}",
                kind=f"life.step.{final_state}",
                source="life_step",
                fact_type="result" if final_state == "completed" else "execution",
                step_id=row.id,
                shared_with_user=False if row.library_work_id else None,
                pursuit_id=row.pursuit_id,
                fact={
                    "description": row.description,
                    "state": final_state,
                    "failure_code": final_failure_code or "",
                    **({"title": pursuit.title} if pursuit is not None else {}),
                },
                result_ref=final_result,
                is_meaningful=final_state == "completed",
                trajectory_kind="result" if share_result else None,
            )
        )
        if pursuit is not None and pursuit.status == "active" and final_state == "completed":
            current = pursuit_changes.get(pursuit.id, {"progress": pursuit.progress, "next_step": pursuit.next_step})
            events.append(
                LifeEventInput(
                    event_key=f"pursuit:{pursuit.id}:step:{row.id}:progressed",
                    kind="life.pursuit.progressed",
                    source="life_step",
                    fact_type="result",
                    pursuit_id=pursuit.id,
                    step_id=row.id,
                    shared_with_user=False if row.library_work_id else None,
                    fact={"title": pursuit.title, "progress": current["progress"], "next_step": current["next_step"]},
                    result_ref=deepcopy(final_result),
                )
            )
    if submitted_requests:
        await db.execute(
            update(LifeActionAdmission)
            .where(LifeActionAdmission.user_id == user_id, LifeActionAdmission.request_id.in_(submitted_requests))
            .values(submitted=True)
        )
    # 大批次分块，避免 PostgreSQL 参数上限；常见任务在一条数据修改 CTE 中完成。
    changes = []
    for model, updates, label in (
        (LifeStep, step_changes, "settled_steps"),
        (LifePursuit, pursuit_changes, "settled_pursuits"),
    ):
        items = list(updates.items())
        for start in range(0, len(items), 400):
            chunk = dict(items[start : start + 400])
            change = _changes_cte(model, user_id, chunk, f"{label}_{start}")
            if len(step_changes) + len(pursuit_changes) > 400:
                await db.execute(select(literal(1)).add_cte(change))
            else:
                changes.append(change)
    if step_changes:
        if state == "running":
            if life_state.activity_step_id not in step_objects:
                activity_step = step_objects[next(iter(step_changes))]
                pursuit = pursuit_objects.get(activity_step.pursuit_id)
                set_step_activity(
                    db,
                    life_state,
                    activity_step,
                    now,
                    shared_with_user=not activity_step.library_work_id
                    and pursuit is not None
                    and pursuit.shared_with_user,
                )
        elif life_state.activity_step_id in step_changes:
            clear_activity_step(db, life_state, kind="result" if state == "completed" else "intent")
    accepted = await _record_event_batch(
        db, user_id, events, life_state, state_changes=len(step_changes), changes=changes
    )
    if original_media is not None and result_ref is not None:
        version_id = result_ref.get("visual_version_id")
        shared = {
            row.id: row
            for row in accepted
            if row.shared_with_user and row.trajectory_kind == "result" and row.result_visual_version_id == version_id
        }
        if shared:
            attached = await db.scalars(
                select(LifeEpisodeMedia.event_id).where(
                    LifeEpisodeMedia.user_id == user_id, LifeEpisodeMedia.event_id.in_(shared)
                )
            )
            for event_id in attached:
                shared.pop(event_id, None)
            if shared:
                asset_ids = await episode_asset_ids(db, user_id, original_media)
                for row in shared.values():
                    alt = (row.fact_json.get("title") or row.fact_json.get("description") or "")[:180]
                    add_original_episode_media(db, user_id, row.id, original_media.kind, alt, asset_ids)
    for objects, updates in ((step_objects, step_changes), (pursuit_objects, pursuit_changes)):
        for identifier, change in updates.items():
            row = objects[identifier]
            for field, value in change.items():
                set_committed_value(row, field, value)
            # Core CTE 不重复发 UPDATE，但 SAVEPOINT 回滚仍需让 ORM 视图失效。
            flag_dirty(row)
    if any(event.shared_with_user for event in accepted) or any(
        pursuit.shared_with_user for pursuit in pursuit_objects.values()
    ):
        emit_ws_event(
            db, user_id=user_id, event_type="companion.life.updated", payload={"revision": life_state.revision}
        )
    return life_state.revision
