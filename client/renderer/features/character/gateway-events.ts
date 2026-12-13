import { refreshOnSignal } from '@/shared/lib/authed-api'
import { log } from '@/shared/lib/log'

import { $fullbodyReference, hydrateFullbodyReference } from './fullbody-reference-store'
import { $avatarAppearance, refreshPortrait } from './portrait-store'
import { applyServerCompanionVoiceId } from './prefs'

const refreshAppearance = refreshOnSignal(async current => {
  if (!(await refreshPortrait()) || !current()) {
    return false
  }

  const avatar = $avatarAppearance.get()

  if (avatar && $fullbodyReference.get().avatarId === avatar.id) {
    return hydrateFullbodyReference(avatar.id, { avatar })
  }

  return true
})

export function onAppearanceChanged(): void {
  void refreshAppearance().catch(error => log.warn('portrait', 'Refresh failed', error))
}

export function applyServerVoiceUpdate(voiceId: string): void {
  void applyServerCompanionVoiceId(voiceId).catch(error =>
    log.warn('voice-selection', 'Could not apply server voice:', error)
  )
}
