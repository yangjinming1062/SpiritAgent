import { atom } from 'nanostores'

import { shellApi } from '@/shared/platform/desktop'
import type { PresentationState } from '@ipc/contracts'

import { watchWindowState } from './window-state'

export const $presentation = atom<PresentationState>({
  effectiveMode: 'window',
  status: 'inactive',
  windowInputEnabled: true,
  failureReason: null,
  supported: false,
  unsupportedReason: null,
  accessibility: { granted: false, requestable: false },
  foreground: false,
  stageAvailable: false,
  fullscreen: false,
  hostWarning: null,
  displayId: null,
  workArea: null,
  systemTray: null,
  displays: [],
  stageEpoch: 0,
  revision: -1,
  switchBlockedReason: null
})

export function hydratePresentation() {
  return watchWindowState(shellApi().presentation, state => {
    if (
      !Number.isSafeInteger(state?.revision) ||
      state.revision < 0 ||
      !['window', 'desktop'].includes(state.effectiveMode) ||
      !['inactive', 'starting', 'active', 'recovering', 'failed'].includes(state.status) ||
      typeof state.fullscreen !== 'boolean' ||
      typeof state.windowInputEnabled !== 'boolean' ||
      typeof state.stageAvailable !== 'boolean' ||
      typeof state.accessibility?.granted !== 'boolean' ||
      !Array.isArray(state.displays)
    ) {
      throw new Error('Invalid presentation state')
    }

    if (state.revision > $presentation.get().revision) {
      $presentation.set(state)
    }
  })
}
