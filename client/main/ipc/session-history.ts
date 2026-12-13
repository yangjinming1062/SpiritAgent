import type { BackendSessionPort } from '../shared/backend-port'
import type { MainIpc } from '../shared/ipc'

import type { SessionHistoryDiskCache } from './session-history-disk-cache'

interface SessionHistoryIpcDeps {
  ensureBackendSession: () => BackendSessionPort
  ipcMain: MainIpc
  sessionHistoryDiskCache: SessionHistoryDiskCache
}

export function registerSessionHistoryIpc({
  ensureBackendSession,
  ipcMain,
  sessionHistoryDiskCache
}: SessionHistoryIpcDeps): void {
  function currentAccountId(authSessionId: string): null | string {
    const current = ensureBackendSession().getSession()

    return current?.sessionId === authSessionId ? current.accountId : null
  }

  ipcMain.handle('spiritagent:session-history:get', async (_event, sessionId, authSessionId) => {
    const accountId = currentAccountId(authSessionId)

    if (!accountId) {
      return null
    }

    const snapshot = await sessionHistoryDiskCache.get(accountId, sessionId)

    return currentAccountId(authSessionId) === accountId ? snapshot : null
  })

  ipcMain.handle('spiritagent:session-history:save', async (_event, sessionId, snapshot, authSessionId) => {
    const accountId = currentAccountId(authSessionId)

    if (!accountId) {
      throw new Error('History cache authentication changed')
    }

    await sessionHistoryDiskCache.save(accountId, sessionId, snapshot)
  })

  ipcMain.handle('spiritagent:session-history:remove', async (_event, sessionId, authSessionId) => {
    const accountId = currentAccountId(authSessionId)

    if (!accountId) {
      throw new Error('History cache authentication changed')
    }

    await sessionHistoryDiskCache.remove(accountId, sessionId)
  })
}
