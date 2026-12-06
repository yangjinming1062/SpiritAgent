import { backendApi } from '../platform/desktop'

import { captureAuthScope } from './authed-api'
import { registerStorageClearHandler } from './storage'

export interface StageVideoLease {
  url: string
  release: () => void
}

interface Entry {
  references: number
  url: string | null
  request: Promise<string>
}

const entries = new Map<string, Entry>()
const failedAssets = new Set<string>()
const liveObjectUrls = new Set<string>()
let generation = 0

export function stageAssetKey(url: string): string {
  return url.split('?')[0]
}

/** 解码失败的文件在下一次实际加载时回源，播放同一作品的备用图使用自己的路径。 */
export function markStageAssetFailed(url: string): void {
  failedAssets.add(stageAssetKey(url))
  const oldest = failedAssets.values().next().value

  if (failedAssets.size > 64 && oldest) {
    failedAssets.delete(oldest)
  }
}

export function stageAssetRequest(url: string): { url: string; reload: boolean } {
  return { url, reload: failedAssets.delete(stageAssetKey(url)) }
}

/** 主进程负责跨窗口磁盘缓存；本窗口的并发消费者共用对象地址。 */
export async function acquireStageVideo(url: string): Promise<StageVideoLease> {
  const key = stageAssetKey(url)
  const request = stageAssetRequest(url)
  let entry = entries.get(key)

  if (!entry || request.reload) {
    const scope = captureAuthScope()
    const epoch = generation
    const created: Entry = { references: 0, url: null, request: Promise.resolve('') }
    created.request = backendApi()
      .apiAssetBuffer({ ...request, preferCache: true })
      .then(bytes => {
        if (!scope?.() || generation !== epoch || entries.get(key) !== created) {
          throw new Error('Stage media account changed')
        }

        if (!bytes?.byteLength) {
          throw new Error('Stage media is empty')
        }

        created.url = URL.createObjectURL(
          new Blob([new Uint8Array(bytes)], {
            type: key.endsWith('.webm') ? 'video/webm' : 'video/mp4'
          })
        )
        liveObjectUrls.add(created.url)

        return created.url
      })
    entry = created
    entries.set(key, entry)
  }

  const held = entry
  held.references += 1
  let released = false

  const release = (): void => {
    if (released) {
      return
    }

    released = true
    held.references -= 1

    if (held.references === 0) {
      if (entries.get(key) === held) {
        entries.delete(key)
      }

      if (held.url && liveObjectUrls.delete(held.url)) {
        URL.revokeObjectURL(held.url)
      }
    }
  }

  try {
    return { url: await held.request, release }
  } catch (error) {
    release()
    throw error
  }
}

registerStorageClearHandler(() => {
  generation += 1

  for (const url of liveObjectUrls) {
    URL.revokeObjectURL(url)
  }

  liveObjectUrls.clear()
  failedAssets.clear()
  entries.clear()
})
