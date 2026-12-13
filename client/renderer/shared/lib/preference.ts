import { preferencesApi } from '@/shared/platform/desktop'
import { $auth } from '@/shared/store/auth'
import { notify } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'
import type { SpiritAgentPrefsSet } from '@ipc/contracts'

import { captureAuthScope } from './authed-api'
import { log } from './log'

export function reportPreference(key: SpiritAgentPrefsSet['key'], value: SpiritAgentPrefsSet['value']): void {
  const auth = $auth.get()

  if (auth.kind !== 'authenticated') {
    return
  }

  const current = captureAuthScope()

  void (async () => {
    try {
      if ((await preferencesApi().prefs.set({ authSessionId: auth.snapshot.sessionId, key, value })) === true) {
        return
      }
    } catch (error) {
      log.warn('preferences', 'Setting failed', error)
    }

    if (current?.()) {
      notify({ kind: 'error', message: getStrings().notifications.errors.preferenceFailed })
    }
  })()
}
