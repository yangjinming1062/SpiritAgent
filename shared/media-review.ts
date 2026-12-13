import type { ApiSchemas } from './api.generated'
import { orderedRows } from './paged-rows'
import { newRequestId } from './request-id'
import { isResourceId } from './resource-id'
import { hasText, isCount, isDateTime, isNullableText } from './validation'

export const mediaReviewCopy = {
  zh: {
    showCandidates: '查看候选',
    approve: '采用这个候选',
    regenerate: '重新生成',
    candidate: '候选',
    working: '正在处理…',
    approved: '已采用',
    loading: '正在读取候选…',
    invalid: '候选信息不完整或已过期，请刷新后重试。',
    mediaLoading: '正在加载预览…',
    mediaFailed: '预览加载失败',
    retryMedia: '重新加载预览',
    notes: '检查说明',
    reload: '刷新候选',
    noCandidate: '尚无可预览的候选',
    identity: '身份',
    goal: '制作目标',
    quality: '画面质量',
    motion: '动作轨迹',
    face: '面部连续性',
    opening: '开场状态',
    pass: '通过',
    review: '存疑',
    fail: '未通过'
  },
  en: {
    showCandidates: 'View candidates',
    approve: 'Use this candidate',
    regenerate: 'Regenerate',
    candidate: 'Candidate',
    working: 'Working…',
    approved: 'Selected',
    loading: 'Loading candidates…',
    invalid: 'Candidate details are incomplete or out of date. Refresh and try again.',
    mediaLoading: 'Loading preview…',
    mediaFailed: 'Preview failed to load',
    retryMedia: 'Reload preview',
    notes: 'Review notes',
    reload: 'Refresh candidates',
    noCandidate: 'No candidate is available yet',
    identity: 'Identity',
    goal: 'Goal',
    quality: 'Quality',
    motion: 'Motion',
    face: 'Facial continuity',
    opening: 'Opening',
    pass: 'Passed',
    review: 'Uncertain',
    fail: 'Failed'
  }
}

export type MediaReviewCopy = (typeof mediaReviewCopy)['zh']

type Job = ApiSchemas['MediaJobView']
const isDigest = (id: string) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)

function validReview(review: ApiSchemas['MediaReviewView'] | null): boolean {
  if (review === null) {
    return true
  }
  if (!Array.isArray(review?.required) || new Set(review.required).size !== review.required.length) {
    return false
  }
  const approval = review.human_approval
  if (
    approval !== null &&
    (!hasText(approval?.request_id) || !isDigest(approval.content_basis_id) || !isDateTime(approval.approved_at))
  ) {
    return false
  }
  for (const name of review.required) {
    if (!['identity', 'goal', 'quality', 'opening', 'motion', 'face'].includes(name)) {
      return false
    }
    const decision = review[name]
    if (decision !== null && (!hasText(decision?.reason) || !['pass', 'review', 'fail'].includes(decision.verdict))) {
      return false
    }
  }
  return true
}

export function validReviewCandidate(candidate: ApiSchemas['MediaCandidateView']): boolean {
  return (
    isDigest(candidate?.id) &&
    typeof candidate.can_approve === 'boolean' &&
    hasText(candidate.preview_url) &&
    /^(?:\/api\/|temp-media\/)/.test(candidate.preview_url) &&
    ['image', 'video'].includes(candidate.media_type) &&
    validReview(candidate.review)
  )
}

export function validReviewJob(job: Job): boolean {
  if (
    !isResourceId(job?.id) ||
    !hasText(job.kind) ||
    !['queued', 'running', 'paused', 'unknown', 'succeeded', 'failed', 'cancelled'].includes(job.state) ||
    !isCount(job.revision) ||
    typeof job.complete !== 'boolean' ||
    !Array.isArray(job.slots)
  ) {
    return false
  }
  const slots = new Set<number>()
  for (const slot of job.slots) {
    if (
      !isCount(slot?.slot) ||
      slots.has(slot.slot) ||
      typeof slot.label !== 'string' ||
      !hasText(slot.status) ||
      typeof slot.can_regenerate !== 'boolean' ||
      typeof slot.delivered !== 'boolean' ||
      !isNullableText(slot.error) ||
      !Array.isArray(slot.candidates)
    ) {
      return false
    }
    slots.add(slot.slot)
    const seen = new Set<string>()
    for (const candidate of slot.candidates) {
      if (!validReviewCandidate(candidate) || seen.has(candidate.id)) {
        return false
      }
      seen.add(candidate.id)
    }
  }
  return true
}

export function validOutfitReviews(jobs: Job[]): boolean {
  return orderedRows(jobs, job => validReviewJob(job) && job.kind === 'outfit.create' && job.slots.length === 1)
}

export function manualMediaRequest(
  job: ApiSchemas['MediaJobView'],
  slot: number,
  action: 'approve' | 'regenerate',
  candidateId?: string,
  previous?: ApiSchemas['MediaManualRequest'] | null
): ApiSchemas['MediaManualRequest'] {
  if (
    previous &&
    previous.expected_revision === job.revision &&
    previous.slot === slot &&
    previous.action === action &&
    previous.candidate_id === (candidateId ?? null)
  ) {
    return previous
  }
  return {
    request_id: newRequestId(),
    slot,
    action,
    candidate_id: candidateId ?? null,
    expected_revision: job.revision
  }
}
