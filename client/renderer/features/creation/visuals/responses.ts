import { getStrings } from '@/shared/strings'
import type { VisualDetail, VisualItem, VisualJob, VisualMediaKind } from '@protocol'

import type { ApiSchemas } from '../../../../../shared/api.generated'
import { isResourceId } from '../../../../../shared/resource-id'
import type { VisualLibrarySection } from '../../../../../shared/visuals'

const positive = (value: number) => Number.isSafeInteger(value) && value > 0
const optionalId = (value: string | null) => value === null || isResourceId(value)
const optionalText = (value: string | null) => value === null || typeof value === 'string'
const validDate = (date: string) => typeof date === 'string' && Number.isFinite(Date.parse(date))
const mediaKind = (kind: VisualMediaKind) => kind === 'image' || kind === 'video'
const states = ['queued', 'running', 'paused', 'succeeded', 'failed', 'cancelled', 'unknown']

function inSection(kind: VisualItem['asset_kind'], section?: VisualLibrarySection | null): boolean {
  return kind === 'actor' ? section !== 'complete' : (kind === 'scene' || kind === 'cinematic') && section !== 'sprite'
}

export function validJob(job: VisualJob, section?: VisualLibrarySection | null): boolean {
  return (
    isResourceId(job?.id) &&
    inSection(job.asset_kind, section) &&
    mediaKind(job.target_kind) &&
    typeof job.image_upgrade === 'boolean' &&
    typeof job.action_name === 'string' &&
    typeof job.stage === 'string' &&
    optionalId(job.target_visual_id) &&
    optionalId(job.result_visual_id) &&
    optionalText(job.error) &&
    validDate(job.updated_at) &&
    states.includes(job.state) &&
    Array.isArray(job.commands) &&
    job.commands.every(command => ['pause', 'resume', 'cancel'].includes(command)) &&
    new Set(job.commands).size === job.commands.length &&
    (job.recovery === null ||
      ['correcting', 'rechecking', 'receiving', 'reconciling', 'waiting_conditions'].includes(job.recovery)) &&
    (job.video_queue === null || ['waiting', 'rate_limited', 'blocked'].includes(job.video_queue?.state))
  )
}

export function checkedJob(job: VisualJob, jobId?: string): VisualJob {
  if (!validJob(job) || (jobId !== undefined && job.id !== jobId)) {
    throw new Error(getStrings().visuals.jobLoadFailed)
  }

  return job
}

export function validItem(item: VisualItem, section?: VisualLibrarySection | null): boolean {
  return (
    isResourceId(item?.id) &&
    inSection(item.asset_kind, section) &&
    mediaKind(item.media_kind) &&
    positive(item.version) &&
    positive(item.width) &&
    positive(item.height) &&
    validDate(item.updated_at) &&
    validDate(item.created_at) &&
    (item.duration_ms === null || positive(item.duration_ms)) &&
    [item.title, item.description, item.status, item.media_url].every(text => typeof text === 'string') &&
    optionalText(item.action_name) &&
    !!item.media_url.trim() &&
    optionalText(item.poster_url) &&
    typeof item.auto_playable === 'boolean' &&
    typeof item.has_original === 'boolean' &&
    optionalId(item.scene_id) &&
    optionalId(item.outfit_id) &&
    optionalId(item.action_id)
  )
}

function validSource(source: VisualDetail['snapshot']['source']): boolean {
  if (typeof source?.presentation_approved !== 'boolean') {
    return false
  }

  if (source.kind === 'analysis') {
    return typeof source.original_filename === 'string'
  }

  if (source.kind === 'scene') {
    return typeof source.scene?.title === 'string'
  }

  return (
    (source.kind === 'actor' || (source.kind === 'cinematic' && typeof source.scene?.title === 'string')) &&
    typeof source.outfit?.name === 'string' &&
    typeof source.action?.name === 'string' &&
    typeof source.action.motion_description === 'string'
  )
}

function validAnalysis(job: ApiSchemas['ImportAnalysisView']): boolean {
  const result = job?.result

  return (
    isResourceId(job?.id) &&
    (states.includes(job.state) || job.state === 'awaiting_input') &&
    typeof job.stage === 'string' &&
    Number.isSafeInteger(job.revision) &&
    job.revision >= 0 &&
    typeof job.user_notes === 'string' &&
    validDate(job.updated_at) &&
    (result === null ||
      (Array.isArray(result?.blocking_reasons) &&
        result.blocking_reasons.every(reason => typeof reason?.reason === 'string') &&
        Array.isArray(result.components) &&
        result.components.every(component => {
          const observation = component?.observation

          return (
            typeof observation?.key === 'string' &&
            ['scene', 'outfit', 'action'].includes(observation.kind) &&
            typeof observation.name === 'string' &&
            typeof observation.description === 'string' &&
            Number.isSafeInteger(component.revision) &&
            component.revision >= 0 &&
            optionalId(component.material_id) &&
            typeof component.can_extract === 'boolean' &&
            typeof component.notes === 'string' &&
            optionalText(component.preview_path) &&
            Array.isArray(component.matches) &&
            component.matches.every(match => isResourceId(match?.material_id) && typeof match.name === 'string')
          )
        })))
  )
}

export function checkedAnalysis(job: ApiSchemas['ImportAnalysisView']): ApiSchemas['ImportAnalysisView'] {
  if (!validAnalysis(job)) {
    throw new Error(getStrings().visuals.detailLoadFailed)
  }

  return job
}

export function checkedDetail(row: VisualDetail, id?: string): VisualDetail {
  if (
    !validItem(row) ||
    (id !== undefined && row.id !== id) ||
    !validSource(row.snapshot?.source) ||
    !positive(row.snapshot.target_width) ||
    !positive(row.snapshot.target_height) ||
    typeof row.snapshot.review_reason !== 'string' ||
    !Array.isArray(row.jobs) ||
    !row.jobs.every(job => validJob(job)) ||
    (row.analysis !== null && !validAnalysis(row.analysis)) ||
    !Array.isArray(row.auto_play_blocks) ||
    !row.auto_play_blocks.every(
      block =>
        typeof block?.reason === 'string' && typeof block.code === 'string' && typeof block.next_step === 'string'
    )
  ) {
    throw new Error(getStrings().visuals.detailLoadFailed)
  }

  return row
}
