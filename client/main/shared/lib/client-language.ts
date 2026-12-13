import type { SettingsSaveResult } from '@ipc/contracts'

import { broadcastToRenderers } from '../utils'

import { buildPrefsHydratedFromConfig } from './config-sync'
import * as store from './runner-config-store'

export function getCurrentLanguage(): 'en' | 'zh' {
  return store.read().language === 'en' ? 'en' : 'zh'
}

export async function setClientLanguage(language: unknown, isCurrent?: () => boolean): Promise<SettingsSaveResult> {
  if (language !== 'zh' && language !== 'en') {
    return { error: 'Unsupported language', ok: false }
  }

  const result = await store.mutate(
    config => {
      config.language = language
    },
    { pushRunner: false, isCurrent }
  )

  if (result.ok && isCurrent?.() !== false) {
    broadcastToRenderers('spiritagent:prefs-hydrated', buildPrefsHydratedFromConfig(store.read()))
  }

  return result
}
