import path from 'node:path'

import type { PresentationMode } from '@ipc/contracts'

import { atomicWriteFile, readWindowPreferences } from '../shared/utils'

interface PresentationPreferences {
  mode: PresentationMode
  displayId: number | null
}

export function createPresentationPreferences(userData: string) {
  const filename = path.join(userData, 'desktop-presentation.json')
  const raw = readWindowPreferences(filename)

  let state: PresentationPreferences = {
    mode: raw.mode === 'desktop' ? 'desktop' : 'window',
    displayId: typeof raw.displayId === 'number' && Number.isSafeInteger(raw.displayId) ? raw.displayId : null
  }

  return {
    get: (): Readonly<PresentationPreferences> => state,
    set: async (patch: Partial<PresentationPreferences>): Promise<void> => {
      const next = { ...state, ...patch }

      if (next.mode !== state.mode || next.displayId !== state.displayId) {
        await atomicWriteFile(filename, JSON.stringify(next))
        state = next
      }
    }
  }
}
