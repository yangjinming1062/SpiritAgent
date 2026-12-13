import { captureAuthScope } from '@/shared/lib/authed-api'
import { ipcErrorStatus, readableError } from '@/shared/lib/ipc-error'
import { log } from '@/shared/lib/log'
import { requestResource } from '@/shared/lib/resource-request'
import { notify } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'
import type { SessionRuntimeInfo, SessionSnapshot } from '@protocol'

import { isResourceId } from '../../../../../shared/resource-id'
import { $callScreenOpen } from '../call-screen'
import type { ConversationRuntime } from '../chat-runtime'
import {
  $chatSessionId,
  $companionSessionId,
  getConversationRuntime,
  retainConversationRuntime,
  setChatSession,
  setCompanionSessionId
} from '../chat-store'
import { loadLocalSessionHistory, syncSessionHistory } from '../session-history-cache'

import { $sessionNavigationError, sessionTokens } from './state'

function navigationError(sessionId: string | null, error: unknown): void {
  log.warn('session-list', 'Conversation load failed', error)
  $sessionNavigationError.set({ sessionId, error: readableError(error, getStrings().chat.nav.loadFailed).message })
}

function isMain(info: SessionRuntimeInfo | undefined): boolean {
  return info?.kind === 'special' && info.system_preset_id === 'companion'
}

async function hydrateLocal(
  runtime: ConversationRuntime,
  id: string,
  current: () => boolean,
  main = false
): Promise<void> {
  if (runtime.$historyHydrated.get()) {
    return
  }

  const before = runtime.captureHistorySync()
  const local = await loadLocalSessionHistory(id)

  if (current() && local?.info && (!main || isMain(local.info)) && !runtime.$historyHydrated.get()) {
    runtime.hydrateSyncedChatMessages(local.messages, local.info, before)
  }
}

export async function refreshConversation(
  runtime: ConversationRuntime,
  id: string,
  current: () => boolean,
  localFirst = false
): Promise<SessionSnapshot | undefined> {
  if (localFirst && !runtime.$chatMessageList.get().length) {
    await hydrateLocal(runtime, id, current)

    if (!current()) {
      return
    }
  }

  const before = runtime.captureHistorySync()
  const result = await syncSessionHistory(id)

  if (!current()) {
    return
  }

  if (runtime.applyRemoteSnapshot(result, before)) {
    void runtime.recoverUnconfirmedSubmission()
  }

  return result
}

export async function switchSession(id: string): Promise<SessionSnapshot | undefined> {
  if ($callScreenOpen.get() && id !== $chatSessionId.get()) {
    notify({ kind: 'info', message: getStrings().chat.callBusyRetry })

    return
  }

  return navigate(id, false)
}

// 模式交接可使用已经显示的缓存，但不能把一个尚未加载的窗口移交给用户。
export async function restoreConversationSelection(id: string): Promise<void> {
  await navigate(id, true)
}

async function navigate(id: string, handoff: boolean): Promise<SessionSnapshot | undefined> {
  const auth = captureAuthScope()

  if (!auth || !isResourceId(id)) {
    if (handoff) {
      throw new Error(getStrings().chat.nav.loadFailed)
    }

    return
  }

  const token = ++sessionTokens.navigation
  $sessionNavigationError.set(null)
  const runtime = getConversationRuntime(id)
  const release = retainConversationRuntime(runtime)
  const current = () => token === sessionTokens.navigation && auth() && runtime.isCurrent()

  try {
    await hydrateLocal(runtime, id, current)

    if (!current()) {
      if (handoff) {
        throw new Error('Conversation restore owner changed')
      }

      return
    }

    if (handoff || runtime.$historyHydrated.get()) {
      setChatSession(id)
    }

    const result = await refreshConversation(runtime, id, current)

    if (!current() || !result || !runtime.$historyHydrated.get() || (handoff && $chatSessionId.get() !== id)) {
      if (handoff || current()) {
        throw new Error(getStrings().chat.nav.loadFailed)
      }

      return
    }

    if (!handoff) {
      setChatSession(id)
    }

    return result
  } catch (error) {
    if (current()) {
      navigationError(id, error)
    }

    if (handoff && (!current() || $chatSessionId.get() !== id || !runtime.$historyHydrated.get())) {
      throw error
    }
  } finally {
    release()
  }
}

interface MainLoad {
  current: () => boolean
  selection?: number
  promise: Promise<string | null>
}
let mainLoad: MainLoad | undefined

// 轻语与主窗口共用读取。只有主动打开主会话才取得导航权。
export const ensureCompanionSession = () => loadMain(false)
export const openMainSession = () => loadMain(true)

function loadMain(select: boolean): Promise<string | null> {
  const current = captureAuthScope()

  if (!current) {
    return Promise.resolve(null)
  }

  if (!mainLoad?.current()) {
    const load: MainLoad = {
      current,
      promise: Promise.resolve()
        .then(() => hydrateMain(load))
        .finally(() => {
          if (mainLoad === load) {
            mainLoad = undefined
          }
        })
    }

    mainLoad = load
  }

  if (select && mainLoad.selection !== sessionTokens.navigation) {
    mainLoad.selection = ++sessionTokens.navigation
    $sessionNavigationError.set(null)
  }

  return mainLoad.promise
}

async function hydrateMain(load: MainLoad): Promise<string | null> {
  const { current } = load
  const selected = () => load.selection === sessionTokens.navigation
  const known = $companionSessionId.get()

  async function read(id: string): Promise<boolean> {
    const runtime = getConversationRuntime(id)
    const release = retainConversationRuntime(runtime)

    try {
      await hydrateLocal(runtime, id, current, true)

      if (!current()) {
        return false
      }

      if (runtime.$historyHydrated.get()) {
        if (runtime.$chatSessionKind.get() !== 'special' || runtime.$chatSessionPresetId.get() !== 'companion') {
          return false
        }

        if (selected()) {
          setChatSession(id)
        }
      }

      const result = await refreshConversation(runtime, id, current)

      if (!current() || !result || !isMain(result.info) || !runtime.$historyHydrated.get()) {
        return false
      }

      setCompanionSessionId(id)

      if (selected()) {
        setChatSession(id)
      }

      return true
    } finally {
      release()
    }
  }

  try {
    if (isResourceId(known)) {
      try {
        if (await read(known)) {
          return known
        }
      } catch (error) {
        if (ipcErrorStatus(error) !== 404) {
          throw error
        }
      }
    }

    if (!current()) {
      return null
    }

    const resource = await requestResource('sessions.get_main_session')

    if (!current()) {
      return null
    }

    if (!isResourceId(resource?.session_id) || !isMain(resource.info) || !(await read(resource.session_id))) {
      throw new Error(getStrings().chat.openMainSessionFailed)
    }

    return resource.session_id
  } catch (error) {
    if (current()) {
      if (selected()) {
        navigationError(known === $chatSessionId.get() ? known : null, error)
      } else {
        log.warn('session-list', 'Companion load failed', error)
      }
    }

    return null
  }
}
