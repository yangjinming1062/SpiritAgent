import path from 'node:path'

import type { App } from 'electron'

import type { SurfaceCompanionPreference } from '@ipc/contracts'

import { isRecord } from '../../../shared/is-record'
import { atomicWriteFile, preserveDamagedFile, readLocalJson } from '../shared/utils'

export const PANEL_SIZE = { height: 720, minHeight: 540, minWidth: 800, width: 1280 }

const DEFAULT_COMPANION: SurfaceCompanionPreference = { enabled: true, side: 'right' }

export function parseCompanionPreference(raw: unknown): SurfaceCompanionPreference | null {
  return isRecord(raw) && typeof raw.enabled === 'boolean' && (raw.side === 'left' || raw.side === 'right')
    ? { enabled: raw.enabled, side: raw.side }
    : null
}

export function createSurfaceCompanionPreferences(app: Pick<App, 'getPath'>, log: (message: string) => void) {
  const file = path.join(app.getPath('userData'), 'main-window-companion.json')
  let preference = DEFAULT_COMPANION
  let damaged = false

  try {
    const stored = readLocalJson(file)
    const parsed = parseCompanionPreference(stored)
    preference = parsed ?? DEFAULT_COMPANION
    damaged = stored !== undefined && !parsed
  } catch (error) {
    damaged = true
    log(`[main-window] companion preference read failed: ${String(error)}`)
  }

  return {
    get: () => ({ ...preference }),
    set: async (next: SurfaceCompanionPreference) => {
      if (damaged) {
        await preserveDamagedFile(file)
      } else if (preference.enabled === next.enabled && preference.side === next.side) {
        return
      }

      await atomicWriteFile(file, JSON.stringify(next))
      preference = { ...next }
      damaged = false
    }
  }
}
