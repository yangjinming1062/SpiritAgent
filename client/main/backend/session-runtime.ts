import type { SafeStorage } from 'electron'

import type { DesktopAuthSnapshot } from '@ipc/contracts'

import type { BackendSessionPort, GetCurrentAuth } from '../shared/backend-port'
import { buildClientContext } from '../shared/client-context'

import type { BackendSessionOptions } from './session'

export interface SessionRuntime {
  buildClientContext: () => ReturnType<typeof buildClientContext>
  ensureBackendSession: () => BackendSessionPort
  getCurrentAuth: GetCurrentAuth
  getSessionAfterRestore: () => Promise<null | DesktopAuthSnapshot>
}

export interface SessionRuntimeDeps {
  createSession: (options: BackendSessionOptions) => BackendSessionPort
  fetchImpl: BackendSessionOptions['fetchImpl']
  log: (chunk: string) => void
  onExpired: (previous: DesktopAuthSnapshot) => void
  onRestored: (snapshot: null | DesktopAuthSnapshot) => void
  safeStorage: SafeStorage
  spiritagentHome: string
  userDataDir: string
}

/** 懒创建并缓存后端会话；首次 ensure 触发 restore，结果经 `onRestored` 交回装配层。 */
export function createSessionRuntime(deps: SessionRuntimeDeps): SessionRuntime {
  let session: null | BackendSessionPort = null
  let restorePromise: Promise<void> = Promise.resolve()
  let restoreFailure: Error | undefined

  function ensureBackendSession(): BackendSessionPort {
    if (session) {
      return session
    }

    session = deps.createSession({
      fetchImpl: deps.fetchImpl,
      log: deps.log,
      onExpired: deps.onExpired,
      safeStorage: deps.safeStorage,
      userDataDir: deps.userDataDir
    })

    restorePromise = session.restoreSession().then(deps.onRestored, (error: unknown) => {
      deps.log(`[session] Restore failed (${error instanceof Error ? error.name : 'unknown'})`)
      restoreFailure = new Error('Could not restore the saved account')
      deps.onRestored(null)
    })

    return session
  }

  async function getSessionAfterRestore(): Promise<null | DesktopAuthSnapshot> {
    const current = ensureBackendSession()

    await restorePromise

    const snapshot = current.getSession()

    if (!snapshot && restoreFailure) {
      throw restoreFailure
    }

    restoreFailure = undefined

    return snapshot
  }

  return {
    buildClientContext: () => buildClientContext(deps.spiritagentHome),
    ensureBackendSession,
    getCurrentAuth: () => ensureBackendSession().getCurrentAuth(),
    getSessionAfterRestore
  }
}
