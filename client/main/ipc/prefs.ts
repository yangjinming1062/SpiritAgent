import { type DesktopServerVoiceSelection, normalizeUiTheme, type SpiritAgentUiTheme } from '@ipc/contracts'

import { isRecord } from '../../../shared/is-record'
import type { MainIpc } from '../shared/ipc'
import * as store from '../shared/lib/runner-config-store'
import { broadcastToRenderers } from '../shared/utils'

interface PrefsIpcDeps {
  applyServerVoice: (payload: DesktopServerVoiceSelection) => Promise<boolean>
  currentSessionId: () => string | null
  ipcMain: MainIpc
  log: (chunk: string) => void
  publishTheme: (theme: SpiritAgentUiTheme) => void
}

function validPref(key: string, value: unknown): boolean {
  switch (key) {
    case 'ui.theme':
      return normalizeUiTheme(value) === value

    case 'companion.voice_id':
      return typeof value === 'string'

    case 'companion.autoplay_voice':

    case 'companion.reduce_transparency':
      return typeof value === 'boolean'

    case 'companion.response_preference':
      return value === 'voice' || value === 'text'

    case 'companion.disturbance_preference':

    case 'companion.disturbance_tier':
      return value === 'still' || value === 'normal' || value === 'autonomous'

    default:
      return false
  }
}

export function registerPrefsIpc({
  applyServerVoice,
  currentSessionId,
  ipcMain,
  log,
  publishTheme
}: PrefsIpcDeps): void {
  ipcMain.handle('spiritagent:prefs:apply-server-voice', (_event, payload: unknown) => {
    if (!isRecord(payload)) {
      return false
    }

    const { accountId, authSessionId, voiceId } = payload

    return (
      typeof accountId === 'string' &&
      typeof authSessionId === 'string' &&
      typeof voiceId === 'string' &&
      applyServerVoice({ accountId, authSessionId, voiceId })
    )
  })

  ipcMain.handle('spiritagent:prefs:set', async (_event, payload: unknown) => {
    if (!isRecord(payload)) {
      return false
    }

    const { key, value, authSessionId } = payload

    if (!authSessionId || currentSessionId() !== authSessionId || typeof key !== 'string' || !validPref(key, value)) {
      return false
    }

    const result = await store.patch(key.split('.'), value, {
      pushRunner: false,
      isCurrent: () => currentSessionId() === authSessionId
    })

    if (!result.ok) {
      log(`[prefs] set ${key} failed: ${result.error || 'unknown'}`)

      return false
    }

    if (currentSessionId() !== authSessionId) {
      return false
    }

    if (key === 'ui.theme') {
      publishTheme(normalizeUiTheme(value))
    }

    if (key === 'companion.reduce_transparency') {
      broadcastToRenderers('spiritagent:prefs-hydrated', {
        accountId: store.mirrorAccountId(),
        companion: { reduce_transparency: value }
      })
    }

    return true
  })
}
