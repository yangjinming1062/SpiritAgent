import { atom, computed } from 'nanostores'

import { captureAuthScope } from '@/shared/lib/authed-api'
import { isClientErrorIpc, isUncertainMutationIpc } from '@/shared/lib/ipc-error'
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

type WardrobeSnapshot = ApiSchemas['OutfitListResponse']

const snapshot = definePersistedAtom<WardrobeSnapshot>({
  key: 'da.companion.wardrobe',
  fallback: { outfits: [], current_outfit_id: null },
  normalize: value => ({
    current_outfit_id: isRecord(value) && isResourceId(value.current_outfit_id) ? value.current_outfit_id : null,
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
export const $currentOutfitId = atom<string | null>(null)
export const $currentOutfit = computed(
  [$outfits, $currentOutfitId],
  (outfits, current) => outfits.find(outfit => outfit.status === 'ready' && outfit.id === current) ?? null
)
export const $wardrobeStatus = atom<'idle' | 'loading' | 'loaded' | 'error'>('idle')
let revision = 0

registerStorageClearHandler(() => {
  revision += 1
  $currentOutfitId.set(null)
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

  $currentOutfitId.set(state.current_outfit_id)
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

async function applyWardrobe(state: WardrobeSnapshot, version: number, revalidateAssets = false): Promise<void> {
  const scope = captureAuthScope()
  snapshot.replace(state)
  await showOutfits(state, version, false, revalidateAssets)

  if (scope?.() && version === revision) {
    $wardrobeStatus.set('loaded')
  }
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

    await applyWardrobe(result.value, version, revalidateAssets)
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

export async function wearOutfit(outfitId: string): Promise<void> {
  const scope = captureAuthScope()
  const started = revision
  let state: WardrobeSnapshot

  try {
    state = await requestResource('companion.put_current_outfit', { body: { outfit_id: outfitId } })
  } catch (error) {
    if (scope?.() && isUncertainMutationIpc(error)) {
      await hydrateWardrobe({ force: true })

      if (scope() && $wardrobeStatus.get() === 'loaded' && $currentOutfitId.get() === outfitId) {
        return
      }
    }

    throw error
  }

  if (!scope?.()) {
    return
  }

  if (started !== revision) {
    await hydrateWardrobe({ force: true })

    return
  }

  await applyWardrobe(state, ++revision)
}

export async function retryOutfitDescription(outfitId: string): Promise<void> {
  await requestResource('companion.post_retry_outfit_description', { path: { outfit_id: outfitId } })
  await hydrateWardrobe({ force: true })
}

/** 衣柜变化事件只作刷新触发；列表端点仍是真相源。 */
export function onOutfitEvent(): void {
  void hydrateWardrobe({ force: true })
}
