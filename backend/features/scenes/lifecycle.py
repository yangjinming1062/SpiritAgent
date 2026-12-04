"""场景制作的恢复与任务归属。"""

from functools import partial

from runtime.lifecycle import RuntimeParticipant

from .service import drain_scene_jobs, resume_scene_jobs


def runtime_participants() -> tuple[RuntimeParticipant, ...]:
    return (
        RuntimeParticipant(
            "scenes.generation",
            recover=partial(resume_scene_jobs, recover_uploads=True),
            resume_user=resume_scene_jobs,
            drain=drain_scene_jobs,
        ),
    )
