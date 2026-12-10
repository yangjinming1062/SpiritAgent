import { atom } from 'nanostores'

import { backendDetailMessage } from '@/shared/lib/ipc-error'
import { log } from '@/shared/lib/log'
import { authedResource, type ResourceArguments } from '@/shared/lib/resource-request'
import { currentClearEpoch, registerStorageClearHandler } from '@/shared/lib/storage'
import { trimOldest } from '@/shared/lib/trim-oldest'
import { backendApi } from '@/shared/platform/desktop'
import { getStrings } from '@/shared/strings'
import type { DesktopApiOperationKey } from '@ipc/contracts'

import type { ApiOperation } from '../../../../../../shared/api'
import type { ApiSchemas } from '../../../../../../shared/api.generated'

export type SceneWire = ApiSchemas['SceneResponse']
export interface SceneAsset extends SceneWire {
  /** 后端原始资产 URL，供受限媒体桥取字节；url 是解析后的可显示 src。 */
  assetUrl: string
  imageLoadFailed: boolean
}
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
const sceneSrcRequests = new Map<string, { reload: boolean; promise: Promise<string> }>()
export const sceneIO = {
  cursors: [undefined] as (string | undefined)[],
  eventVersion: -1,
  listRequest: 0,
  mutationRevision: 0,
  nextRead: 0,
  stateRequest: 0,
  submitting: false
}

export function toScene(row: SceneWire, url: string, imageLoadFailed = false): SceneAsset {
  return { ...row, assetUrl: row.url || '', url, imageLoadFailed }
}

export function sceneImageKey(url: string): string {
  return url.startsWith('/api/') ? url.split(/[?#]/, 1)[0] : url
}

/** 不变的内部资源路径复用已经解码的图，换图和重试仍等新图解码完成。 */
export async function resolveScene(row: SceneWire, reload = false): Promise<SceneAsset> {
  if (!row.url) {
    return toScene(row, '')
  }

  const key = sceneImageKey(row.url)
  const epoch = currentClearEpoch()
  const existing = sceneSrcRequests.get(key)
  const cached = detailCache.get(row.id)
  const immutable = row.url.startsWith('/api/') || row.url.startsWith('data:')

  try {
    if (existing && (!reload || existing.reload)) {
      return toScene(row, await existing.promise)
    }

    if (!reload && immutable && cached?.url && !cached.imageLoadFailed && sceneImageKey(cached.assetUrl) === key) {
      return toScene(row, cached.url)
    }

    const promise = (async (): Promise<string> => {
      const src = /^(?:https?:|data:)/.test(row.url)
        ? row.url
        : await backendApi().apiAsset({ url: row.url, preferCache: true, reload })

      if (!src || epoch !== currentClearEpoch()) {
        throw new Error('Scene image unavailable')
      }

      const image = new Image()
      image.src = src
      await image.decode()

      return src
    })().finally(() => {
      if (sceneSrcRequests.get(key)?.promise === promise) {
        sceneSrcRequests.delete(key)
      }
    })

    sceneSrcRequests.set(key, { reload, promise })

    return toScene(row, await promise)
  } catch (error) {
    if (epoch === currentClearEpoch()) {
      log.warn('scene', 'Scene image could not be loaded:', error)

      return toScene(row, detailCache.get(row.id)?.url ?? '', true)
    }

    return toScene(row, '', true)
  }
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
  sceneIO.stateRequest++
  sceneIO.listRequest++
  sceneIO.eventVersion = -1
  sceneIO.submitting = false
  $sceneLibrary.set([])
  detailCache.clear()
  detailReads.clear()
  sceneSrcRequests.clear()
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

export const sceneError = (error: unknown): string =>
  backendDetailMessage(error, getStrings().living.toasts.sceneRegenerateFailed)

// 写请求使在途的状态读取失效；返回非空 body，失败或请求期间账户被清理则抛出可直接展示的文案。
export async function sceneRequest<K extends DesktopApiOperationKey>(
  operation: K,
  ...args: ResourceArguments<K>
): Promise<ApiOperation<K>['response']> {
  const epoch = currentClearEpoch()
  sceneIO.mutationRevision++
  sceneIO.stateRequest++
  const result = await authedResource(operation, ...args)

  if (epoch !== currentClearEpoch()) {
    throw new Error(getStrings().living.toasts.sceneRegenerateFailed)
  }

  if (!result.ok) {
    throw result.reason === 'err' ? result.error : new Error(getStrings().living.toasts.sceneRegenerateFailed)
  }

  if (result.value === undefined || result.value === null) {
    throw new Error(getStrings().living.toasts.sceneRegenerateFailed)
  }

  return result.value
}
