import { isVoicePlaybackRecord, type VoicePlaybackChanged, type VoicePlaybackScope } from '@ipc/contracts'

import { isResourceId } from '../../../shared/resource-id'
import { isCount, validList } from '../../../shared/validation'
import type { BackendSessionPort } from '../shared/backend-port'
import type { MainIpc } from '../shared/ipc'
import { broadcastToRenderers } from '../shared/utils'

import type { VoicePlaybackStore } from './voice-playback-store'

export function registerVoicePlaybackIpc({
  ipcMain,
  ensureBackendSession,
  store
}: {
  ipcMain: MainIpc
  ensureBackendSession: () => BackendSessionPort
  store: VoicePlaybackStore
}): void {
  function access(scope: VoicePlaybackScope) {
    if (!scope || !isResourceId(scope.sessionId) || typeof scope.authSessionId !== 'string') {
      throw new Error('Invalid voice playback scope')
    }

    const current = ensureBackendSession().getSession()

    if (!current || current.sessionId !== scope.authSessionId) {
      return null
    }

    return {
      accountId: current.accountId,
      sessionId: scope.sessionId,
      isCurrent: () => ensureBackendSession().getSession()?.sessionId === scope.authSessionId,
      publish: (change: VoicePlaybackChanged['change']) =>
        broadcastToRenderers('spiritagent:voice-playback:changed', {
          authSessionId: scope.authSessionId,
          sessionId: scope.sessionId,
          change
        })
    }
  }

  ipcMain.handle('spiritagent:voice-playback:get', async (_event, scope) => {
    const owner = access(scope)

    return owner ? store.get(owner) : null
  })
  ipcMain.handle('spiritagent:voice-playback:update', async (_event, update) => {
    const owner = access(update)

    if (
      !isResourceId(update.messageId) ||
      !isCount(update.bubbleIndex) ||
      (update.kind !== 'read' && (update.kind !== 'progress' || !isVoicePlaybackRecord(update)))
    ) {
      throw new Error('Invalid voice playback update')
    }

    return owner ? store.update(owner, update) : null
  })
  ipcMain.handle('spiritagent:voice-playback:remove', async (_event, removal) => {
    const owner = access(removal)

    if (removal.messageIds !== undefined && !validList(removal.messageIds, isResourceId)) {
      throw new Error('Invalid voice playback removal')
    }

    return owner ? store.remove(owner, removal.messageIds) : null
  })
}
