from infrastructure.ai.providers.base import ProviderError, VideoJobState, VideoJobStatus
from infrastructure.ai.providers.http import ProviderResultUnknownError
from infrastructure.text import valid_identifier

VIDEO_REFERENCE_IMAGE_LABELS = "参考图编号对应：{labels}。"


def submitted_video(task_id: object, base_url: str) -> VideoJobStatus:
    if not valid_identifier(task_id):
        raise ProviderResultUnknownError("POST", base_url)
    return VideoJobStatus(task_id=task_id, status="queued")


def video_poll_result(
    task_id: str,
    statuses: dict[str, VideoJobState],
    *,
    returned_id: object,
    status: object,
    download_url: object,
    error: object,
) -> VideoJobStatus:
    # 异常回执交回队列沿原句柄核对，不能把其他任务的成品交给当前用户。
    if returned_id != task_id:
        raise ProviderError("Video response does not match the requested task")
    state = statuses.get(status.lower()) if isinstance(status, str) else None
    if state is None:
        raise ProviderError("Video response has no recognized status")
    url = None
    if state == "succeeded" and download_url is not None:
        if not isinstance(download_url, str):
            raise ProviderError("Video response has an invalid download URL")
        url = download_url.strip() or None
    if isinstance(error, dict):
        error = error.get("message") or error.get("code") or error
    return VideoJobStatus(task_id=task_id, status=state, download_url=url, error=str(error) if error else None)
