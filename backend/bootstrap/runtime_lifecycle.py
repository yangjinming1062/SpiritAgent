"""集中登记模块的准备、恢复、维护与关闭能力。"""

from entrypoints.desktop.handlers import drain as drain_user_sessions
from entrypoints.scheduler.cron import stop_scheduler
from features.action_library.lifecycle import runtime_participants as action_participants
from features.appearance.lifecycle import runtime_participants as appearance_participants
from features.companion.lifecycle import runtime_participants as companion_participants
from features.configuration.social_accounts import runtime_participants as social_account_participants
from features.conversation.call_records import recover_call_records
from features.conversation.submissions import recover_interrupted_submissions
from features.jobs.worker import configure_work, drain_work, start_work, stop_work
from features.journal.diary_search import DIARY_SEARCH_WORKER
from features.life.episode_media import EPISODE_MEDIA_WORK
from features.life.execution import LIFE_STEP_WORK
from features.life.search import LIFE_SEARCH_WORKER
from features.media.lifecycle import runtime_participants as media_participants
from features.media.video_jobs import VIDEO_WORK_KIND, run_video_work
from features.media.video_queue.lifecycle import runtime_participants as video_queue_participants
from features.memory.lifecycle import runtime_participants as memory_participants
from features.scenes.lifecycle import runtime_participants as scene_participants
from features.visuals.generation import run_visual_work
from features.visuals.lifecycle import runtime_participants as visuals_participants
from features.visuals.work import VISUAL_WORK_KIND
from infrastructure.ai.decision import cancel_decision_request
from runtime.events.loop import drain_event_tasks, stop_event_loop
from runtime.lifecycle import RUNTIME_LIFECYCLE, RuntimeParticipant
from workflows.automation.standard_turns import STANDARD_CRON_WORK_KIND, execute_standard_turn
from workflows.life_execution import execute_life_work
from workflows.life_media import execute_episode_media_work
from workflows.onboarding.initial_appearance import resume_initial_appearance
from workflows.scheduling import drain as drain_scheduling
from workflows.visual_events import drain_visual_events
from workflows.visual_imports import import_runtime_participants
from workflows.visual_preparation import (
    resume_base_motion_preparation,
    start_base_motion_preparation,
    stop_base_motion_preparation,
)
from workflows.visual_stage_preparation import queue_stage_preparation, start_stage_preparation, stop_stage_preparation


def configure_runtime_lifecycle() -> None:
    configure_work(
        {
            STANDARD_CRON_WORK_KIND: execute_standard_turn,
            VIDEO_WORK_KIND: run_video_work,
            VISUAL_WORK_KIND: run_visual_work,
            LIFE_STEP_WORK: execute_life_work,
            EPISODE_MEDIA_WORK: execute_episode_media_work,
        },
        settle_on_maintenance=frozenset({VIDEO_WORK_KIND, VISUAL_WORK_KIND}),
    )
    RUNTIME_LIFECYCLE.configure(
        (
            *video_queue_participants(),
            *media_participants(),
            *action_participants(),
            *visuals_participants(),
            *import_runtime_participants(),
            RuntimeParticipant("visuals.events", drain=drain_visual_events),
            RuntimeParticipant(
                "visuals.preparation",
                prepare=start_base_motion_preparation,
                resume_user=resume_base_motion_preparation,
                stop_producer=stop_base_motion_preparation,
            ),
            RuntimeParticipant(
                "visuals.stage_preparation",
                prepare=start_stage_preparation,
                resume_user=queue_stage_preparation,
                stop_producer=stop_stage_preparation,
            ),
            *appearance_participants(),
            *scene_participants(),
            RuntimeParticipant("onboarding.initial_assets", recover=resume_initial_appearance),
            *companion_participants(),
            *social_account_participants(),
            *memory_participants(),
            LIFE_SEARCH_WORKER.participant(),
            DIARY_SEARCH_WORKER.participant(),
            RuntimeParticipant("chat.submissions", prepare=recover_interrupted_submissions),
            RuntimeParticipant("chat.calls", prepare=recover_call_records),
            RuntimeParticipant("ai.decision", drain=cancel_decision_request),
            RuntimeParticipant("desktop.connections", settle=drain_user_sessions),
            RuntimeParticipant("scheduler", stop_producer=stop_scheduler, drain=drain_scheduling),
            RuntimeParticipant("jobs.durable_work", recover=start_work, stop_producer=stop_work, drain=drain_work),
            RuntimeParticipant("events", stop_producer=stop_event_loop, drain=drain_event_tasks),
        )
    )
