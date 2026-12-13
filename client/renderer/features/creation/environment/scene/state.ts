import { atom } from 'nanostores'

import { registerStorageClearHandler } from '@/shared/lib/storage'
import { trimOldest } from '@runtime'

import type { ApiSchemas } from '../../../../../../shared/api.generated'
import { isResourceId } from '../../../../../../shared/resource-id'

export type SceneAsset = ApiSchemas['SceneResponse']
export type SceneCreationResult =
  | { kind: 'created'; sceneId: string }
  | { kind: 'unavailable' }
  | { kind: 'failed'; message: string; outcome: 'rejected' | 'unknown' }
export type SceneCreationIssue = Extract<SceneCreationResult, { kind: 'failed' }> & { inspected: boolean }
export interface SceneMutationIssue {
  baseline: SceneAsset
  message: string
  inspected: boolean
  pending: boolean
}
export const $sceneLibrary = atom<SceneAsset[]>([])
export const $sceneDetails = atom<Record<string, SceneAsset>>({})
export const $sceneLibraryStatus = atom<'idle' | 'loading' | 'loaded' | 'error'>('idle')
export const $sceneCreationIssue = atom<SceneCreationIssue | null>(null)
export const $sceneMutationIssues = atom<Record<string, SceneMutationIssue>>({})
export const $sceneTotal = atom(0)
export const $sceneHasMore = atom(false)
export const $scenePage = atom(0)
export const $sceneQuery = atom('')
export const PAGE_SIZE = 24
export const detailCache = new Map<string, SceneAsset>()
export const detailReads = new Map<string, number>()
export const sceneIO = {
  cursors: [undefined] as (string | undefined)[],
  revision: 0,
  nextRead: 0,
  submitting: false
}

function validSize(value: SceneAsset['image_size']): boolean {
  return (
    value === null ||
    (!!value &&
      Number.isSafeInteger(value.width) &&
      value.width > 0 &&
      Number.isSafeInteger(value.height) &&
      value.height > 0)
  )
}

export function validScene(row: SceneAsset): boolean {
  if (!isResourceId(row?.id)) {
    return false
  }

  const { regeneration, target_size } = row

  return (
    (row.review_job_id === null || isResourceId(row.review_job_id)) &&
    ['pending', 'paused', 'ready', 'description_failed', 'failed', 'cancelled'].includes(row.status) &&
    ['onboarding', 'llm', 'nightly', 'user_request'].includes(row.origin) &&
    (row.source === 'generated' || row.source === 'user_upload') &&
    [row.stage, row.title, row.description, row.requirements, row.prompt, row.url].every(
      value => typeof value === 'string'
    ) &&
    typeof row.can_retry_generation === 'boolean' &&
    Number.isSafeInteger(row.attempt_count) &&
    row.attempt_count >= 0 &&
    (row.reference_url === null || typeof row.reference_url === 'string') &&
    (row.error === null || typeof row.error === 'string') &&
    validSize(row.source_size) &&
    validSize(row.image_size) &&
    validSize(target_size) &&
    (target_size === null ||
      (target_size.width <= 16384 &&
        target_size.height <= 16384 &&
        target_size.width * target_size.height <= 64 * 1024 * 1024)) &&
    (regeneration === null ||
      (typeof regeneration?.task_id === 'string' &&
        !!regeneration.task_id &&
        typeof regeneration.stage === 'string' &&
        ['pending', 'ready', 'failed', 'cancelled'].includes(regeneration.status) &&
        (regeneration.error === null || typeof regeneration.error === 'string')))
  )
}

export function cacheSceneDetails(entries: SceneAsset[], read: number): void {
  for (const entry of entries) {
    if (read < (detailReads.get(entry.id) ?? -1)) {
      continue
    }

    detailReads.set(entry.id, read)
    detailCache.delete(entry.id)
    detailCache.set(entry.id, entry)
  }

  trimOldest(detailCache, 48)

  for (const id of detailReads.keys()) {
    if (!detailCache.has(id)) {
      detailReads.delete(id)
    }
  }

  $sceneDetails.set(Object.fromEntries(detailCache))
}

registerStorageClearHandler(() => {
  sceneIO.revision++
  sceneIO.submitting = false
  $sceneLibrary.set([])
  detailCache.clear()
  detailReads.clear()
  $sceneDetails.set({})
  $sceneLibraryStatus.set('idle')
  $sceneCreationIssue.set(null)
  $sceneMutationIssues.set({})
  $sceneTotal.set(0)
  $sceneHasMore.set(false)
  sceneIO.cursors = [undefined]
  $scenePage.set(0)
  $sceneQuery.set('')
})
