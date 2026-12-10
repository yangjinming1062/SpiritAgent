import type { SafeStorage } from 'electron'

import { errorMessage } from '@runtime'

import type { BackendSessionPort, SessionSnapshotPort } from '../shared/backend-port'
import { buildClientContext } from '../shared/client-context'

import type { BackendSessionOptions } from './session'

export interface SessionRuntime {
  buildClientContext: () => ReturnType<typeof buildClientContext>
  ensureBackendSession: () => BackendSessionPort
  /** 当前会话 ID 与 token；任一缺失时为 null。 */
  getCurrentAuth: () => null | { sessionId: string; token: string }
  getSessionAfterRestore: () => Promise<null | SessionSnapshotPort>
}

export interface SessionRuntimeDeps {
  createSession: (options: BackendSessionOptions) => BackendSessionPort
  fetchImpl: BackendSessionOptions['fetchImpl']
  log: (chunk: string) => void
  onExpired: (previous: SessionSnapshotPort) => void
  onRestored: (snapshot: null | SessionSnapshotPort) => void
  safeStorage: SafeStorage
  spiritagentHome: string
  userDataDir: string
}

/** 懒创建并缓存后端会话；首次 ensure 触发 restore，结果经 `onRestored` 交回装配层。 */
export function createSessionRuntime(deps: SessionRuntimeDeps): SessionRuntime {
  let session: null | BackendSessionPort = null
  let restorePromise: Promise<void> = Promise.resolve()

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
      deps.log(`[session] restore failed: ${errorMessage(error)}`)
      deps.onRestored(null)
    })

    return session
  }

  async function getSessionAfterRestore(): Promise<null | SessionSnapshotPort> {
    const current = ensureBackendSession()

    await restorePromise

    return current.getSession()
  }

  return {
    buildClientContext: () => buildClientContext(deps.spiritagentHome),
    ensureBackendSession,
    getCurrentAuth: () => {
      const current = ensureBackendSession()
      const sessionId = current.getSession()?.sessionId
      const token = current.getToken()

      return sessionId && token ? { sessionId, token } : null
    },
    getSessionAfterRestore
  }
}
