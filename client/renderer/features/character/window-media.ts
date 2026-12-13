import { atom } from 'nanostores'

import { registerStorageClearHandler } from '@/shared/lib/storage'

import type { ApiSchemas } from '../../../../shared/api.generated'

type StageLayout = ApiSchemas['StageCompositionLayout']

/** app 将统一舞台计划投影到此端口；character 不依赖成品库。 */
export interface WindowActorMedia {
  key: string
  localPlayId?: string | null
  owner: string
  url: string
  loop: boolean
  baseKey: string | null
  layout: StageLayout
  body: ApiSchemas['ActorClipBody'] | null
}

export const $windowActorMedia = atom<WindowActorMedia | null>(null)
export const $windowActorPlayback = atom<{
  key: string
  status: 'started' | 'finished' | 'failed' | 'interrupted'
  error?: string
} | null>(null)

registerStorageClearHandler(() => {
  $windowActorMedia.set(null)
  $windowActorPlayback.set(null)
})
