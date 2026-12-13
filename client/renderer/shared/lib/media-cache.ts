import { assetKey } from '@client-shared/asset-url'
import type { AssetRequest } from '@ipc/contracts'
import { trimOldest } from '@runtime'

import { backendApi } from '../platform/desktop'
import { $auth } from '../store/auth'

import { captureAuthScope } from './authed-api'
import { mediaBlob } from './media-object-url'
import { currentStorageAccount, registerStorageClearHandler } from './storage'

function assetOwner() {
  const auth = $auth.get()

  return auth.kind === 'authenticated'
    ? { accountId: auth.snapshot.accountId, authSessionId: auth.snapshot.sessionId }
    : { accountId: currentStorageAccount(), authSessionId: null }
}

export function loadAssetDataUrl(request: AssetRequest & { cacheOnly?: boolean }) {
  return backendApi().apiAsset({ ...request, ...assetOwner() })
}

export interface MediaLease {
  url: string
  release: () => void
}

interface Entry {
  references: number
  reloading: boolean
  request: Promise<string>
}

const entries = new Map<string, Entry>()
const failedAssets = new Set<string>()
const liveObjectUrls = new Map<string, Blob>()

export function previewBlob(url: string): Blob | undefined {
  return liveObjectUrls.get(url)
}

export function markStageAssetFailed(url: string): void {
  failedAssets.add(assetKey(url))
  trimOldest(failedAssets, 64)
}

export function stageAssetRequest(url: string): { url: string; reload: boolean } {
  return { url, reload: failedAssets.delete(assetKey(url)) }
}

export function acquireStageVideo(url: string): Promise<MediaLease> {
  return acquireMedia('video', stageAssetRequest(url))
}

// 预览和舞台共用同一份字节。重试可替换入口，正在播放的旧地址由最后一位使用者释放。
export async function acquireMedia(
  type: 'audio' | 'video' | 'image',
  { url, reload }: { url: string; reload: boolean }
): Promise<MediaLease> {
  const scope = captureAuthScope()

  if (!scope) {
    throw new Error('Media requires an active account')
  }

  const owner = assetOwner()
  const key = owner.authSessionId + ':' + type + ':' + assetKey(url)
  let entry = entries.get(key)

  if (!entry || (reload && !entry.reloading)) {
    const request = backendApi()
      .apiAssetBuffer({ ...owner, url, reload, preferCache: true })
      .then(asset => {
        if (
          !scope() ||
          !(asset?.bytes instanceof Uint8Array) ||
          !asset.bytes.byteLength ||
          typeof asset.mime !== 'string' ||
          !asset.mime.startsWith(type + '/')
        ) {
          throw new Error('Media type, bytes or account changed')
        }

        const blob = mediaBlob(asset)
        const src = URL.createObjectURL(blob)
        liveObjectUrls.set(src, blob)

        return src
      })

    entry = { references: 0, reloading: reload, request }
    entries.set(key, entry)
  }

  const held = entry
  held.references++
  let released = false

  const release = (): void => {
    if (released) {
      return
    }

    released = true

    if (--held.references === 0) {
      if (entries.get(key) === held) {
        entries.delete(key)
      }

      if (src && liveObjectUrls.delete(src)) {
        URL.revokeObjectURL(src)
      }
    }
  }

  let src: string | undefined

  try {
    src = await held.request

    if (!scope()) {
      throw new Error('Media session changed')
    }

    held.reloading = false

    return { url: src, release }
  } catch (error) {
    release()
    throw error
  }
}

registerStorageClearHandler(() => {
  for (const url of liveObjectUrls.keys()) {
    URL.revokeObjectURL(url)
  }

  liveObjectUrls.clear()
  failedAssets.clear()
  entries.clear()
})
