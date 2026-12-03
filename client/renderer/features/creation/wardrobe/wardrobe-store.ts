import { atom, computed } from 'nanostores'

import { $stageOutfit } from '@/features/character'
import { captureAuthScope } from '@/shared/lib/authed-api'
import { isClientErrorIpc } from '@/shared/lib/ipc-error'
import { log } from '@/shared/lib/log'
import { authedResource, requestResource } from '@/shared/lib/resource-request'
import { currentClearEpoch, definePersistedAtom, registerStorageClearHandler } from '@/shared/lib/storage'
import { backendApi } from '@/shared/platform/desktop'
import { $auth } from '@/shared/store/auth'

import type { ApiSchemas } from '../../../../../shared/api.generated'
import { isRecord } from '../../../../../shared/is-record'
import { isResourceId } from '../../../../../shared/resource-id'

type OutfitStatus = ApiSchemas['OutfitResponse']['status']

interface WardrobeOutfit {
  id: string
  name: string
  description: string | null
  descriptionStatus: 'pending' | 'processing' | 'ready' | 'failed'
  descriptionError: string | null
  fullbodyPath: string | null
  fullbodyUrl: string | null
  status: OutfitStatus
}

type OutfitResponse = ApiSchemas['OutfitResponse']

type WardrobeSnapshot = Pick<ApiSchemas['OutfitListResponse'], 'outfits'>

const snapshot = definePersistedAtom<WardrobeSnapshot>({
  key: 'da.companion.wardrobe',
  fallback: { outfits: [] },
  normalize: value => ({
    outfits:
      isRecord(value) && Array.isArray(value.outfits) && value.outfits.every(isOutfitResponse) ? value.outfits : []
  })
})

function isOutfitResponse(value: unknown): value is OutfitResponse {
  return (
    isRecord(value) &&
    isResourceId(value.id) &&
    typeof value.name === 'string' &&
    (value.description === null || typeof value.description === 'string') &&
    typeof value.description_status === 'string' &&
    ['pending', 'processing', 'ready', 'failed'].includes(value.description_status) &&
    (value.description_error === null || typeof value.description_error === 'string') &&
    typeof value.fullbody_url === 'string' &&
    typeof value.status === 'string' &&
    ['draft', 'ready'].includes(value.status)
  )
}

export const $outfits = atom<WardrobeOutfit[]>([])
/** 当前舞台实际呈现的造型；只用于素材页的默认造型，不参与制作流程。 */
export const $presentedOutfit = computed(
  [$outfits, $stageOutfit],
  (outfits, presented) =>
    outfits.find(outfit => outfit.status === 'ready' && outfit.fullbodyPath === presented?.path.split('?', 1)[0]) ??
    null
)
export const $wardrobeStatus = atom<'idle' | 'loading' | 'loaded' | 'error'>('idle')
let revision = 0

registerStorageClearHandler(() => {
  revision += 1
  $outfits.set([])
  $wardrobeStatus.set('idle')
})

async function showOutfits(
  state: WardrobeSnapshot,
  version: number,
  cacheOnly: boolean,
  revalidateAssets = false
): Promise<void> {
  const epoch = currentClearEpoch()

  const current = (): boolean =>
    version === revision && epoch === currentClearEpoch() && $auth.get().kind === 'authenticated'

  if (!current()) {
    return
  }

  const previous = new Map($outfits.get().map(outfit => [outfit.id, outfit]))
  $outfits.set(
    state.outfits.map((o): WardrobeOutfit => {
      const old = previous.get(o.id)
      const fullbodyPath = o.fullbody_url.split('?', 1)[0] || null

      return {
        id: o.id,
        name: o.name,
        description: o.description,
        descriptionStatus: o.description_status,
        descriptionError: o.description_error,
        fullbodyPath,
        fullbodyUrl: old?.fullbodyPath === fullbodyPath ? old.fullbodyUrl : null,
        status: o.status
      }
    })
  )

  await Promise.all(
    state.outfits.map(async (o): Promise<void> => {
      if (!o.fullbody_url) {
        return
      }

      try {
        const url = await backendApi().apiAsset({ url: o.fullbody_url, preferCache: !revalidateAssets, cacheOnly })

        if (url && current()) {
          $outfits.set($outfits.get().map(item => (item.id === o.id ? { ...item, fullbodyUrl: url } : item)))
        }
      } catch (err) {
        if (!cacheOnly && current() && !isClientErrorIpc(err)) {
          log.warn('wardrobe', 'outfit image unavailable', err)
        }
      }
    })
  )
}

let wardrobeRequest: Promise<void> | null = null

interface WardrobeHydrateOptions {
  force?: boolean
  revalidateAssets?: boolean
}

/** 普通读取合并请求；写入和事件刷新作废较早快照，避免旧穿着覆盖新状态。 */
export async function hydrateWardrobe(options: WardrobeHydrateOptions = {}): Promise<void> {
  const { force = false, revalidateAssets = false } = options

  if (wardrobeRequest && !force && !revalidateAssets) {
    return wardrobeRequest
  }

  const request = (async (): Promise<void> => {
    const scope = captureAuthScope()

    if (!scope) {
      return
    }

    const version = ++revision
    const current = (): boolean => version === revision && scope()

    $wardrobeStatus.set('loading')

    if ($outfits.get().length === 0) {
      await showOutfits(snapshot.get(), version, true)
    }

    const result = await authedResource('companion.get_outfits')

    if (!current()) {
      return
    }

    if (!result.ok || !result.value) {
      if (!result.ok && result.reason === 'err' && !isClientErrorIpc(result.error)) {
        log.warn('wardrobe', 'hydrateWardrobe failed', result.error)
      }

      $wardrobeStatus.set('error')

      return
    }

    const state = { outfits: result.value.outfits }

    snapshot.replace(state)
    await showOutfits(state, version, false, revalidateAssets)

    if (current()) {
      $wardrobeStatus.set('loaded')
    }
  })()

  wardrobeRequest = request

  try {
    await request
  } finally {
    if (wardrobeRequest === request) {
      wardrobeRequest = null
    }
  }
}

export async function deleteOutfit(outfitId: string): Promise<void> {
  await requestResource('companion.delete_outfit_route', { path: { outfit_id: outfitId } })
  await hydrateWardrobe({ force: true })
}

export async function retryOutfitDescription(outfitId: string): Promise<void> {
  await requestResource('companion.post_retry_outfit_description', { path: { outfit_id: outfitId } })
  await hydrateWardrobe({ force: true })
}

/** 衣柜变化事件只作刷新触发；列表端点仍是真相源。 */
export function onOutfitEvent(): void {
  void hydrateWardrobe({ force: true })
}
