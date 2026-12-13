import type { dialog, WebContents } from 'electron'

import type { DesktopAuthSnapshot } from '@ipc/contracts'
import { errorMessage } from '@runtime'

import { isAccountId } from '../../shared/accounts'
import type { BackendClientContext, BackendSessionPort } from '../shared/backend-port'
import { writeStoredBackendUrl } from '../shared/config'
import type { MainIpc } from '../shared/ipc'
import { showAccountRemovalError } from '../shared/lib/account-removal'
import { broadcastToRenderers, createSerialQueue } from '../shared/utils'

interface AuthBroadcasterDeps {
  syncRunner: () => Promise<void>
  onAuthChanged: () => void
  configSync: { handleAuthUserChanged: (accountId: null | string) => Promise<void> }
  ensureBackendSession: () => BackendSessionPort
  log: (message: string) => void
  rebuildTrayMenu: () => void
}

export function createAuthBroadcaster(deps: AuthBroadcasterDeps) {
  function isCurrentSession(snapshot: DesktopAuthSnapshot | null): boolean {
    return deps.ensureBackendSession().getSession()?.sessionId === snapshot?.sessionId
  }

  function refreshTray() {
    try {
      deps.rebuildTrayMenu()
    } catch (error) {
      deps.log(`[auth] tray refresh failed: ${errorMessage(error)}`)
    }
  }

  async function broadcastAuthChanged(snapshot: null | DesktopAuthSnapshot, removedAccountId?: string): Promise<void> {
    if (!isCurrentSession(snapshot)) {
      return
    }

    // 凭据已生效。托盘或某个窗口的异常不能阻止其他窗口与本机服务切换。
    refreshTray()

    try {
      deps.onAuthChanged()
    } catch (error) {
      deps.log(`[auth] connection update failed: ${errorMessage(error)}`)
    }

    try {
      await deps.configSync.handleAuthUserChanged(snapshot?.accountId ?? null)
    } catch (error) {
      deps.log(`[auth] config update failed: ${errorMessage(error)}`)
    }

    if (!isCurrentSession(snapshot)) {
      return
    }

    const runner = deps.syncRunner()

    try {
      broadcastToRenderers('spiritagent:auth:changed', { snapshot, removedAccountId })
    } catch (error) {
      deps.log(`[auth] window notification failed: ${errorMessage(error)}`)
    }

    await runner
  }

  function onSessionRestored(snapshot: null | DesktopAuthSnapshot): void {
    if (!snapshot) {
      refreshTray()

      return
    }

    void broadcastAuthChanged(snapshot).catch(error =>
      deps.log(`[session] restore notification failed: ${errorMessage(error)}`)
    )
  }

  return { broadcastAuthChanged, onSessionRestored }
}

interface AuthIpcDeps {
  broadcastAuthChanged: (session: null | DesktopAuthSnapshot, removedAccountId?: string) => Promise<void>
  buildClientContext: () => { client_context?: BackendClientContext }
  ensureBackendSession: () => BackendSessionPort
  getSessionAfterRestore: () => Promise<null | DesktopAuthSnapshot>
  log: (message: string) => void
  onAccountIdentityChanged: () => Promise<void>
  beforeAccountSwitch: () => Promise<void>
  spiritagentHome: string
}

export function registerAuthIpc({
  clearAccountCaches,
  deps,
  ipcMain
}: {
  clearAccountCaches: (accountId: string) => Promise<void>
  deps: AuthIpcDeps
  ipcMain: MainIpc
}): {
  removeAccount: (accountId: string, isLive?: () => boolean) => Promise<void>
  switchAccount: (accountId: string) => Promise<DesktopAuthSnapshot>
  publishExpiredSession: (previous: DesktopAuthSnapshot) => Promise<void>
} {
  const enqueueAction = createSerialQueue()
  const clientContext = () => deps.buildClientContext().client_context ?? null
  let refreshing: { owner: string; promise: Promise<DesktopAuthSnapshot> } | undefined
  let pendingExpiry: DesktopAuthSnapshot | null = null

  async function publishChange(
    previous: null | DesktopAuthSnapshot,
    next: null | DesktopAuthSnapshot,
    options: { removedAccountId?: string; selectedAccountId?: null | string } = {}
  ): Promise<void> {
    const expiry = pendingExpiry
    const retired = previous ?? expiry
    const previousAccountId = retired?.accountId ?? options.selectedAccountId ?? null
    const changed = previousAccountId !== (next?.accountId ?? null)

    const selected = next && deps.ensureBackendSession().getSelectedAccount()

    if (
      selected &&
      selected.id === next?.accountId &&
      !(await writeStoredBackendUrl(deps.spiritagentHome, selected.baseUrl))
    ) {
      deps.log('[auth] saving backend URL to desktop-config.json failed')
    }

    try {
      await deps.broadcastAuthChanged(next, options.removedAccountId)
    } finally {
      if (changed) {
        try {
          await deps.onAccountIdentityChanged()
        } catch (error) {
          deps.log(`[auth] returning to sprite after account change failed: ${errorMessage(error)}`)
        }
      }
    }

    if (pendingExpiry === expiry) {
      pendingExpiry = null
    }
  }

  function switchAccount(accountId: string): Promise<DesktopAuthSnapshot> {
    return enqueueAction(async () => {
      const session = deps.ensureBackendSession()
      const previous = session.getSession()
      const selectedAccountId = session.getSelectedAccount()?.id ?? null
      await deps.beforeAccountSwitch()
      const next = await session.switchAccount(accountId, { clientContext: clientContext() })

      if (previous?.sessionId !== next.sessionId) {
        await publishChange(previous, next, { selectedAccountId })
      }

      return next
    })
  }

  function removeAccount(accountId: string, isLive?: () => boolean): Promise<void> {
    const session = deps.ensureBackendSession()
    const previous = session.getSession()
    const selectedAccountId = session.getSelectedAccount()?.id ?? null

    return enqueueAction(async () => {
      if (
        (isLive && !isLive()) ||
        previous?.sessionId !== session.getSession()?.sessionId ||
        selectedAccountId !== (session.getSelectedAccount()?.id ?? null) ||
        !session.listAccounts().some(item => item.id === accountId)
      ) {
        throw new Error('账户状态已变化，请重新选择。')
      }

      await session.removeAccount(accountId)
      const next = session.getSession()
      const selectedAccountAfter = session.getSelectedAccount()?.id ?? null

      try {
        await clearAccountCaches(accountId)
      } finally {
        // 凭据已移除：即使缓存删除失败，窗口和 Runner 也必须离开旧账户。
        if (previous?.accountId !== next?.accountId || selectedAccountId !== selectedAccountAfter) {
          await publishChange(previous, next, { removedAccountId: accountId, selectedAccountId })
        } else {
          await deps.broadcastAuthChanged(next, accountId)
        }
      }
    })
  }

  ipcMain.handle('spiritagent:auth:activate', (_event, payload) =>
    enqueueAction(async () => {
      const session = deps.ensureBackendSession()
      const previous = session.getSession()
      const selectedAccountId = session.getSelectedAccount()?.id ?? null
      const next = await session.activate({ ...(payload || {}), clientContext: clientContext() })

      await publishChange(previous, next, { selectedAccountId })

      return next
    })
  )

  ipcMain.handle('spiritagent:auth:refresh', () => {
    const session = deps.ensureBackendSession()
    const owner = session.getSession()?.sessionId

    if (!owner) {
      throw new Error('请先登录。')
    }

    if (refreshing?.owner === owner) {
      return refreshing.promise
    }

    // 先合并同一会话的刷新，再与换号、登出排队。
    const promise = enqueueAction(async () => {
      if (session.getSession()?.sessionId !== owner) {
        throw new Error('账户会话已切换。')
      }

      const next = await session.refresh({ clientContext: clientContext() })
      await deps.broadcastAuthChanged(next)

      return next
    }).finally(() => {
      if (refreshing?.promise === promise) {
        refreshing = undefined
      }
    })

    refreshing = { owner, promise }

    return promise
  })

  ipcMain.handle('spiritagent:auth:logout', (_event, sessionId) =>
    enqueueAction(async () => {
      if (typeof sessionId !== 'string' || !sessionId) {
        throw new Error('Invalid logout request.')
      }

      const session = deps.ensureBackendSession()
      const previous = session.getSession()
      const result = await session.logout(sessionId)

      if (!result.ignored || !session.getSession()) {
        await publishChange(previous, null)
      }

      return result
    })
  )

  ipcMain.handle('spiritagent:auth:get-session', () => deps.getSessionAfterRestore())

  return {
    removeAccount,
    switchAccount,
    publishExpiredSession: previous => {
      // 凭据已被清掉，先保留原会话供先入队的换号操作完成 Runner 交接。
      pendingExpiry = previous

      return enqueueAction(async () => {
        if (pendingExpiry === previous && !deps.ensureBackendSession().getSession()) {
          await publishChange(previous, null)
        }
      })
    }
  }
}

interface DesktopAccountIpcDeps {
  dialog: Pick<typeof dialog, 'showErrorBox'>
  ensureBackendSession: () => BackendSessionPort
  addAccount: () => Promise<void>
  switchAccount: (accountId: string) => Promise<DesktopAuthSnapshot>
  removeAccount: (accountId: string, isLive?: () => boolean) => Promise<void>
  isDesktopSender: (sender: WebContents) => boolean
  quitApp: () => void
}

export function registerDesktopAccountIpc({ deps, ipcMain }: { deps: DesktopAccountIpcDeps; ipcMain: MainIpc }): void {
  let removalBusy = false

  const assertDesktopAccountSender = (sender: WebContents): void => {
    if (!deps.isDesktopSender(sender)) {
      throw new Error('仅桌面入口允许此操作。')
    }
  }

  ipcMain.handle('spiritagent:desktop:accounts', event => {
    assertDesktopAccountSender(event.sender)

    return deps.ensureBackendSession().listAccounts()
  })

  ipcMain.handle('spiritagent:desktop:switch-account', async (event, id: unknown) => {
    assertDesktopAccountSender(event.sender)

    if (!isAccountId(id)) {
      throw new Error('无效账户。')
    }

    await deps.switchAccount(id)
  })

  ipcMain.handle('spiritagent:desktop:add-account', async event => {
    assertDesktopAccountSender(event.sender)
    await deps.addAccount()
  })

  ipcMain.handle('spiritagent:desktop:remove-account', async (event, id: unknown) => {
    assertDesktopAccountSender(event.sender)

    if (!isAccountId(id) || event.sender.isDestroyed()) {
      throw new Error('无效账户或桌面窗口。')
    }

    if (removalBusy) {
      throw new Error('正在移除账户。')
    }

    removalBusy = true

    try {
      await deps.removeAccount(id, () => !event.sender.isDestroyed() && deps.isDesktopSender(event.sender))
    } catch (error) {
      showAccountRemovalError(deps.dialog, error)
    } finally {
      removalBusy = false
    }
  })

  ipcMain.handle('spiritagent:desktop:quit', event => {
    assertDesktopAccountSender(event.sender)
    deps.quitApp()
  })
}
