import { atom } from 'nanostores'

import { captureAuthScope, sharedAccountRead } from '@/shared/lib/authed-api'
import { ipcErrorStatus, isUncertainMutationIpc } from '@/shared/lib/ipc-error'
import { log } from '@/shared/lib/log'
import { requestResource } from '@/shared/lib/resource-request'
import {
  currentClearEpoch,
  definePersistedAtom,
  registerStorageClearHandler,
  registerStorageRestoreHandler
} from '@/shared/lib/storage'
import { assetKey } from '@client-shared/asset-url'
import type { AvatarAppearance } from '@protocol'

import { isRecord } from '../../../../shared/is-record'
import { isResourceId } from '../../../../shared/resource-id'

import { resolvePortraitUrl } from './avatar-image'

interface PersistedPortrait {
  assetUrl: string
  avatarId: string
}

const portraitPersisted = definePersistedAtom<Partial<PersistedPortrait>>({
  fallback: {},
  isPersistable: (val): val is PersistedPortrait =>
    isRecord(val) && isResourceId(val.avatarId) && typeof val.assetUrl === 'string' && !!val.assetUrl.trim(),
  key: 'da.companion.portrait'
})

export const $activeAvatarId = atom<string | null>(portraitPersisted.get()?.avatarId ?? null)
export const $avatarAppearance = atom<AvatarAppearance | null>(null)
export const $portraitUrl = atom<string | null>(null)
export const $regenFeedback = atom('')
let revision = 0
let selectionTail: Promise<unknown> = Promise.resolve()

export function validAvatar(value: AvatarAppearance): boolean {
  return (
    isResourceId(value?.id) &&
    typeof value.asset_url === 'string' &&
    !!value.asset_url.trim() &&
    typeof value.seed_fullbody_url === 'string' &&
    typeof value.is_fullbody_confirmed === 'boolean' &&
    (!value.is_fullbody_confirmed || !!value.seed_fullbody_url.trim()) &&
    Number.isSafeInteger(value.identity_revision) &&
    value.identity_revision >= 0 &&
    (value.preparation_status === null ||
      ['queued', 'running', 'paused', 'unknown', 'succeeded', 'failed', 'cancelled'].includes(
        value.preparation_status
      )) &&
    (value.preparation_error === null || typeof value.preparation_error === 'string') &&
    value.status === 'succeeded'
  )
}

function restoreCachedPortrait(): void {
  const saved = portraitPersisted.get()
  $activeAvatarId.set(saved?.avatarId ?? null)

  if (saved.assetUrl) {
    const epoch = currentClearEpoch()
    void resolvePortraitUrl(saved.assetUrl, { cacheOnly: true }).then(url => {
      if (url && epoch === currentClearEpoch() && portraitPersisted.get() === saved && !$portraitUrl.get()) {
        $portraitUrl.set(url)
      }
    })
  }
}

async function publish(avatar: AvatarAppearance, current: () => boolean, reload = false): Promise<string | null> {
  if (!validAvatar(avatar)) {
    throw new Error('Invalid avatar response')
  }

  const version = ++revision
  const saved = portraitPersisted.get()

  const cached =
    !reload &&
    saved.avatarId === avatar.id &&
    saved.assetUrl &&
    assetKey(saved.assetUrl) === assetKey(avatar.asset_url) &&
    $portraitUrl.get()

  const url = cached || (await resolvePortraitUrl(avatar.asset_url, { preferCache: !reload, reload }))

  if (version !== revision || !current()) {
    return null
  }

  $portraitUrl.set(url)
  $activeAvatarId.set(avatar.id)
  $avatarAppearance.set(avatar)
  portraitPersisted.set({ avatarId: avatar.id, assetUrl: avatar.asset_url })

  return url
}

const portrait = sharedAccountRead(async current => {
  try {
    const avatar = await requestResource('companion.get_avatar')

    if (!current()) {
      return false
    }

    await publish(avatar, current)

    return current() && $avatarAppearance.get() === avatar
  } catch (error) {
    if (current()) {
      if (ipcErrorStatus(error) === 404) {
        revision++
        portraitPersisted.reset()
        $portraitUrl.set(null)
        $activeAvatarId.set(null)
        $avatarAppearance.set(null)

        return true
      }

      log.warn('portrait', 'Could not refresh portrait', error)
    }

    return false
  }
})

export const hydratePortrait = portrait.read

export function refreshPortrait(): Promise<boolean> {
  portrait.invalidate()

  return hydratePortrait()
}

export async function applyPortrait(
  avatar: AvatarAppearance,
  isCurrent: () => boolean,
  reload = false
): Promise<string | null> {
  if (!isCurrent()) {
    return null
  }

  const epoch = currentClearEpoch()
  portrait.invalidate()

  return publish(avatar, () => epoch === currentClearEpoch() && isCurrent(), reload)
}

export function reloadPortraitImage(): Promise<string | null> {
  const avatar = $avatarAppearance.get()

  return avatar ? publish(avatar, () => $avatarAppearance.get() === avatar, true) : Promise.resolve(null)
}

export function selectAvatar(avatarId: string): Promise<boolean> {
  const isCurrent = captureAuthScope()

  if (!isCurrent || !isResourceId(avatarId)) {
    return Promise.resolve(false)
  }

  // 按点击顺序提交。回执丢失只读回当前选择，不重放写入。
  const selection = selectionTail.then(async () => {
    if (!isCurrent()) {
      return false
    }

    let selected

    try {
      selected = await requestResource('companion.put_avatar_select', { path: { avatar_id: avatarId } })
    } catch (error) {
      if (!isCurrent()) {
        return false
      }

      if (!isUncertainMutationIpc(error)) {
        throw error
      }

      selected = await requestResource('companion.get_avatar')

      if (selected.id !== avatarId) {
        throw error
      }
    }

    if (selected?.id !== avatarId) {
      throw new Error('Avatar selection returned a different identity')
    }

    await applyPortrait(selected, isCurrent)

    return isCurrent() && $activeAvatarId.get() === avatarId
  })

  selectionTail = selection.catch(() => false)

  return selection
}

registerStorageClearHandler(() => {
  revision++
  selectionTail = Promise.resolve()
  portrait.invalidate()
  $portraitUrl.set(null)
  $activeAvatarId.set(null)
  $avatarAppearance.set(null)
  $regenFeedback.set('')
})

registerStorageRestoreHandler(restoreCachedPortrait)
restoreCachedPortrait()
