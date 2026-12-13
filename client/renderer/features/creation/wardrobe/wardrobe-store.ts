import { atom, computed } from 'nanostores'

import { captureAuthScope, refreshOnSignal } from '@/shared/lib/authed-api'
import { deepEqual } from '@/shared/lib/deep-equal'
import { isUncertainMutationIpc } from '@/shared/lib/ipc-error'
import { log } from '@/shared/lib/log'
import { requestResource } from '@/shared/lib/resource-request'
import { definePersistedAtom, registerStorageClearHandler } from '@/shared/lib/storage'
import { getStrings } from '@/shared/strings'

import type { ApiSchemas } from '../../../../../shared/api.generated'
import { validOutfit, validWardrobe } from '../../../../../shared/visual-materials'

type Outfit = ApiSchemas['OutfitResponse']
type Wardrobe = ApiSchemas['OutfitListResponse']

const snapshot = definePersistedAtom<Wardrobe>({
  key: 'da.companion.wardrobe',
  fallback: { outfits: [], current_outfit_id: null },
  isPersistable: validWardrobe
})

export const $outfits = computed(snapshot.$atom, state => state.outfits)
export const $currentOutfitId = computed(snapshot.$atom, state => state.current_outfit_id)
export const $currentOutfit = computed(
  snapshot.$atom,
  state => state.outfits.find(item => item.id === state.current_outfit_id) ?? null
)
export const $wardrobeStatus = atom<'idle' | 'loading' | 'loaded' | 'error'>('idle')
let revision = 0
let selection: Promise<void> = Promise.resolve()

registerStorageClearHandler(() => {
  revision++
  selection = Promise.resolve()
  $wardrobeStatus.set('idle')
})

function applyWardrobe(next: Wardrobe) {
  revision++

  if (!deepEqual(snapshot.get(), next)) {
    snapshot.set(next)
  }

  $wardrobeStatus.set('loaded')
}

export const hydrateWardrobe = refreshOnSignal(async current => {
  const version = ++revision
  $wardrobeStatus.set('loading')

  try {
    const next = await requestResource('companion.get_outfits')

    if (!current() || version !== revision) {
      return false
    }

    if (!validWardrobe(next)) {
      throw new Error('Invalid wardrobe')
    }

    applyWardrobe(next)

    return true
  } catch (error) {
    if (current() && version === revision) {
      log.warn('wardrobe', 'Could not refresh wardrobe', error)
      $wardrobeStatus.set('error')
    }

    return false
  }
})

export function onOutfitEvent(): void {
  void hydrateWardrobe()
}

// 交错推送或丢失回执时，以一次列表读取核实结果，绝不重放操作。
async function changeWardrobe(
  write: () => Promise<Wardrobe | void>,
  confirmed: (state: Wardrobe) => boolean,
  failure: string
) {
  const current = captureAuthScope()

  if (!current) {
    throw new Error(failure)
  }

  const start = revision
  let cause

  try {
    const next = await write()

    if (!current()) {
      return
    }

    if (next && start === revision && validWardrobe(next) && confirmed(next)) {
      applyWardrobe(next)

      return
    }
  } catch (error) {
    if (!current() || !isUncertainMutationIpc(error)) {
      throw error
    }

    cause = error
  }

  const read = await hydrateWardrobe()

  if (current() && (!read || !confirmed(snapshot.get()))) {
    throw cause ?? new Error(failure)
  }
}

export function wearOutfit(outfitId: string): Promise<void> {
  const current = captureAuthScope()

  const next = selection.then(() => {
    if (current?.()) {
      return changeWardrobe(
        () => requestResource('companion.put_current_outfit', { body: { outfit_id: outfitId } }),
        state => state.current_outfit_id === outfitId,
        getStrings().living.outfit.wearFailed
      )
    }
  })

  selection = next.catch(() => undefined)

  return next
}

export function deleteOutfit(outfitId: string): Promise<void> {
  const failure = getStrings().living.outfit.deleteFailed

  return changeWardrobe(
    async () => {
      const result = await requestResource('companion.delete_outfit_route', { path: { outfit_id: outfitId } })

      if (result?.ok !== true) {
        throw new Error(failure)
      }
    },
    state => !state.outfits.some(item => item.id === outfitId),
    failure
  )
}

export function retryOutfitDescription(outfitId: string): Promise<void> {
  const failure = getStrings().living.outfit.descriptionRetryFailed

  const complete = (item: Outfit) =>
    item.id === outfitId && item.status === 'ready' && item.description_status !== 'failed'

  return changeWardrobe(
    async () => {
      const result = await requestResource('companion.post_retry_outfit_description', { path: { outfit_id: outfitId } })

      if (!validOutfit(result) || !complete(result)) {
        throw new Error(failure)
      }
    },
    state => state.outfits.some(complete),
    failure
  )
}
