import type { Dictionary } from '@/shared/strings'
import type { VisualItem, VisualJob } from '@protocol'

import { visualJobStatusKey } from '../../../../../shared/visuals'

export type VisualsCopy = Dictionary['visuals']

export function formatDuration(
  durationMs: number | null | undefined,
  seconds: (value: number) => string
): string | null {
  return durationMs && durationMs > 0 ? seconds(Math.round(durationMs / 1000)) : null
}

/** 准备任务优先标注动作名称，其余按动作与目标媒体类型。 */
export function visualJobLabel(job: VisualJob, t: VisualsCopy): string {
  if (job.image_upgrade) {
    return t.upgradeTitle
  }

  if (job.request_source === 'base_preparation' || job.request_source === 'stage_preparation') {
    const title = job.request_source === 'stage_preparation' ? t.dailyScene : t.preparationJob

    return job.action_name ? `${title} · ${job.action_name}` : title
  }

  if (!job.action_name) {
    return job.target_kind === 'video' ? t.jobVideo : t.jobImage
  }

  const mediaKind = job.target_kind === 'video' ? t.mediaKindVideo : t.mediaKindImage

  return `${job.action_name} · ${mediaKind}`
}

export function visualJobStatus(job: VisualJob, t: VisualsCopy): string {
  return t.jobState[visualJobStatusKey(job)]
}

export function visualDisplayTitle(item: VisualItem, t: VisualsCopy): string {
  const mediaKind = item.media_kind === 'video' ? t.mediaKindVideo : t.mediaKindImage

  return item.title.trim() || (item.action_name ? `${item.action_name} · ${mediaKind}` : t.untitledVisual)
}
