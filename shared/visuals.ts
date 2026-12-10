import type { ApiSchemas } from './api.generated'
import { isRecord } from './is-record'

export const VISUAL_LIBRARY_SECTIONS = ['complete', 'sprite'] as const
export type VisualLibrarySection = (typeof VISUAL_LIBRARY_SECTIONS)[number]

export const VISUAL_CREATION_INTENTS = {
  complete: ['video', 'photo'],
  sprite: ['motion']
} as const satisfies Record<VisualLibrarySection, readonly string[]>

export type VisualCreationIntent = (typeof VISUAL_CREATION_INTENTS)[VisualLibrarySection][number]

export const VISUAL_DESCRIPTION_MAX_LENGTH = 1000

export function visualRefinementMaxLength(description: string): number {
  const baseLength = description.trim().length
  // composeDescribedInput inserts a newline between the description and a nonempty refinement.
  return Math.max(0, VISUAL_DESCRIPTION_MAX_LENGTH - (baseLength ? baseLength + 1 : 0))
}

type ReferenceMediaKind = ApiSchemas['VisualReferenceUpload']['media_kind']

export type VisualReferenceSelection = ApiSchemas['VisualReferenceUpload'] & { name: string }

export const VISUAL_REFERENCE_MAX_MIB: Record<ReferenceMediaKind, number> = { image: 20, video: 40 }

const REFERENCE_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
const REFERENCE_VIDEO_TYPES = ['video/mp4', 'video/quicktime']

export function visualReferenceAccept(video: boolean): string {
  return [
    ...REFERENCE_IMAGE_TYPES,
    '.png,.jpg,.jpeg,.webp,.gif',
    ...(video ? [...REFERENCE_VIDEO_TYPES, '.mp4,.mov'] : [])
  ].join(',')
}

export function visualReferenceKind(file: File, video: boolean): ReferenceMediaKind | null {
  if (REFERENCE_IMAGE_TYPES.includes(file.type) || /\.(png|jpe?g|webp|gif)$/i.test(file.name)) {
    return 'image'
  }
  return video && (REFERENCE_VIDEO_TYPES.includes(file.type) || /\.(mp4|mov)$/i.test(file.name)) ? 'video' : null
}

export function isVisualReferenceSelection(value: unknown): value is VisualReferenceSelection {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    (value.media_kind === 'image' || value.media_kind === 'video') &&
    typeof value.preview_url === 'string' &&
    typeof value.name === 'string'
  )
}

/** 草稿引用的素材已失效：客户端据此作废预览并让用户重新整理，而不是原样重试。 */
const STALE_DRAFT_CODES = ['material_not_ready', 'material_missing', 'material_mismatch'] as const

export function isStaleDraftError(code: string | null | undefined): boolean {
  return STALE_DRAFT_CODES.some(item => item === code)
}

/** 同一请求身份已绑定不同内容：换新请求身份或重新整理，不能原样重试。 */
export function isRequestConflictError(code: string | null | undefined): boolean {
  return code === 'request_conflict'
}

/** 环境动态整理的默认描述；整理请求与草稿绑定核对共用同一取值。 */
export const SCENERY_DEFAULT_DESCRIPTION = '让这个环境自然地动起来'

/** 环境动态整理时冻结的用户输入；与表单不一致时草稿作废，必须重新整理。 */
export interface MotionPlanInputs {
  description: string
  sceneId: string
  phase: '' | 'dawn' | 'day' | 'dusk' | 'night'
}

export function sameMotionInputs(a: MotionPlanInputs, b: MotionPlanInputs): boolean {
  return a.description === b.description && a.sceneId === b.sceneId && a.phase === b.phase
}

/** 任务尚未收尾：列表与详情据此标注等待中的状态。 */
export function isPendingVisualState(state: string | null | undefined): boolean {
  return isAdvancingVisualState(state) || state === 'paused' || state === 'awaiting_input'
}

/** 会自动推进的状态；暂停与终态不会自行变化，不据此轮询。 */
export function isAdvancingVisualState(state: string | null | undefined): boolean {
  return state === 'queued' || state === 'running'
}

export function activeImageUpgrade(job: ApiSchemas['VisualJobView']): boolean {
  return job.image_upgrade && (isPendingVisualState(job.state) || job.state === 'unknown')
}

export function latestImageUpgrade(
  jobs: readonly ApiSchemas['VisualJobView'][]
): ApiSchemas['VisualJobView'] | undefined {
  return jobs.find(activeImageUpgrade) ?? jobs.find(job => job.image_upgrade && job.state === 'failed')
}

export function showVisualJobRecord(job: Pick<ApiSchemas['VisualJobView'], 'state' | 'request_source'>): boolean {
  return job.request_source === 'user_requested' || isPendingVisualState(job.state) || job.state === 'unknown'
}

export function visualJobStatusKey(job: Pick<ApiSchemas['VisualJobView'], 'state' | 'recovery' | 'commands'>) {
  const recovering = isPendingVisualState(job.state) || job.state === 'unknown'
  return recovering && !job.commands.includes('resume') ? (job.recovery ?? job.state) : job.state
}

export function visualJobDiagnostic(job: Pick<ApiSchemas['VisualJobView'], 'state' | 'error'>): string | null {
  return job.state === 'failed' || job.state === 'cancelled' ? job.error : null
}
