import { log } from '@/shared/lib/log'
import { requestResource } from '@/shared/lib/resource-request'
import { currentClearEpoch, registerStorageClearHandler } from '@/shared/lib/storage'
import { backendApi } from '@/shared/platform/desktop'
import { currentAuthSessionId } from '@/shared/store/auth'
import { $gateway } from '@/shared/store/gateway'
import { getStrings } from '@/shared/strings'
import type { SessionMessage, SessionRuntimeInfo, SessionSnapshot } from '@protocol'

import type { ApiSchemas } from '../../../../shared/api.generated'
import { validHistoryMessages } from '../../../../shared/message-content'
import { compareResourceIds } from '../../../../shared/resource-id'

import type { ConversationRuntime } from './chat-runtime'
import { removeVoicePlayback } from './voice-playback'

export async function requestHistoryPage(
  sessionId: string,
  query: { before_id: string; limit: number } | { around_id: string }
) {
  const page = await requestResource('sessions.get_session_history', { path: { session_id: sessionId }, query })

  if (
    !page ||
    !validHistoryMessages(page.messages) ||
    typeof page.has_more !== 'boolean' ||
    page.next_cursor !== (page.has_more ? page.messages[0]?.id : null) ||
    (page.has_more && !page.next_cursor) ||
    ('around_id' in query
      ? !page.messages.some(row => row.id === query.around_id)
      : page.messages.length > query.limit ||
        (page.messages.length && compareResourceIds(page.messages.at(-1)!.id, query.before_id) >= 0))
  ) {
    throw new Error(getStrings().chat.nav.loadFailed)
  }

  return page
}

type HistoryEntry =
  | { kind: 'available'; info?: SessionRuntimeInfo; messages?: SessionMessage[] }
  | { kind: 'invalidated' | 'deleted' }

interface PendingHistorySync {
  authSessionId: string
  epoch: number
  entry: HistoryEntry
  promise: Promise<SessionSnapshot>
}

const entries = new Map<string, HistoryEntry>()
const syncs = new Map<string, PendingHistorySync>()

function getEntry(sessionId: string): HistoryEntry {
  const entry = entries.get(sessionId) ?? { kind: 'available' }
  entries.set(sessionId, entry)

  return entry
}

function readEntry(entry: HistoryEntry): { info?: SessionRuntimeInfo; messages: SessionMessage[] } | null {
  return entry.kind === 'available' && entry.messages ? { info: entry.info, messages: [...entry.messages] } : null
}

export async function loadLocalSessionHistory(sessionId: string) {
  const authSessionId = currentAuthSessionId()

  if (!authSessionId) {
    return null
  }

  const epoch = currentClearEpoch()
  const entry = getEntry(sessionId)

  if (entry.kind !== 'available' || entry.messages) {
    return readEntry(entry)
  }

  try {
    const snap = await backendApi().sessionHistory.get(sessionId, authSessionId)

    if (epoch !== currentClearEpoch() || currentAuthSessionId() !== authSessionId) {
      return null
    }

    const current = getEntry(sessionId)

    if (current !== entry) {
      return readEntry(current)
    }

    if (snap) {
      entry.info = snap.info
    }

    return snap
  } catch (error) {
    log.warn('session-history', 'load local history failed:', error)

    return null
  }
}

// 快照由主进程写入。渲染层只保留会话信息与读取身份，不向主进程回传整段历史。
export function rememberSessionSnapshot(snapshot: SessionSnapshot): void {
  const id = snapshot.session_id
  const pending = syncs.get(id)
  const current = entries.get(id)

  if (current?.kind !== 'deleted' && (!pending || pending.entry === current)) {
    entries.set(id, { kind: 'available', info: snapshot.info })
  }
}

// 手动压缩和清空同时通过 HTTP 与网关到达，缓存、语音和可见历史共用提交路径。
export function applyHistoryChange(
  runtime: ConversationRuntime,
  payload: ApiSchemas['SessionClearResult'] | ApiSchemas['SessionCompressionResult']
) {
  const { session_id: id, messages } = payload

  if (!messages) {
    return
  }

  rememberFullHistory(id, messages)

  if (!runtime.isCurrent() || runtime.$chatSessionId.get() !== id) {
    return
  }

  runtime.$olderCursor.set(null)
  runtime.hydrateChatMessages(messages)

  if ('cleared_count' in payload) {
    removeVoicePlayback(id)
  } else {
    runtime.setSessionContextUsage({
      contextLimit: payload.usage.context_window,
      totalTokens: payload.usage.total_tokens
    })
  }
}

export function rememberFullHistory(sessionId: string, messages: SessionMessage[]): void {
  // 编辑、撤回及压缩也可能来自普通请求。只有网关快照可以重新启用已失效的缓存。
  const previous = getEntry(sessionId)
  const authSessionId = currentAuthSessionId()

  if (previous.kind !== 'available' || !authSessionId) {
    return
  }

  const snapshot = { info: previous.info, messages }
  const entry: HistoryEntry = { kind: 'available', ...snapshot }
  entries.set(sessionId, entry)
  void backendApi()
    .sessionHistory.save(sessionId, snapshot, authSessionId)
    .then(() => {
      entry.messages = undefined
    })
    .catch(error => log.warn('session-history', 'persist failed:', error))
}

export function syncSessionHistory(sessionId: string): Promise<SessionSnapshot> {
  const epoch = currentClearEpoch()
  const authSessionId = currentAuthSessionId()
  const entry = getEntry(sessionId)

  if (!authSessionId || entry.kind === 'deleted') {
    return Promise.reject(new Error(getStrings().chat.nav.loadFailed))
  }

  // 同一窗口的重叠请求共用重试，否则后启动的请求可能接受网关共用的旧读取。
  const pending = syncs.get(sessionId)

  if (pending?.authSessionId === authSessionId && pending.epoch === epoch) {
    return pending.promise
  }

  const sync: PendingHistorySync = {
    authSessionId,
    epoch,
    entry,
    promise: Promise.resolve()
      .then(() => synchronizeHistory(sessionId, sync))
      .finally(() => {
        if (syncs.get(sessionId) === sync) {
          syncs.delete(sessionId)
        }
      })
  }

  syncs.set(sessionId, sync)

  return sync.promise
}

async function synchronizeHistory(sessionId: string, sync: PendingHistorySync): Promise<SessionSnapshot> {
  const isCurrent = (): boolean => sync.epoch === currentClearEpoch() && currentAuthSessionId() === sync.authSessionId
  let rejectedReadId = 0

  for (let attempt = 0; attempt < 3 && isCurrent(); attempt++) {
    const entry = getEntry(sessionId)

    if (entry.kind === 'deleted') {
      break
    }

    sync.entry = entry
    const result: SessionSnapshot = await requestResource('sessions.snapshot', { path: { session_id: sessionId } })

    if (!isCurrent()) {
      break
    }

    if (result.session_id !== sessionId) {
      throw new Error('History snapshot belongs to a different session')
    }

    const current = entries.get(sessionId)
    const readId = result.snapshot_read_id

    if (entry === current && (readId === undefined || readId > rejectedReadId)) {
      $gateway.get()?.receiveSnapshot?.(result)

      return result
    }

    // 网关可能合并重叠请求，重试只接受未被本次同步拒绝过的读取。
    if (readId !== undefined) {
      rejectedReadId = Math.max(rejectedReadId, readId)
    }
  }

  throw new Error(getStrings().chat.nav.loadFailed)
}

function discardHistory(sessionId: string, kind: 'invalidated' | 'deleted'): void {
  const previous = getEntry(sessionId)

  if (previous.kind === 'deleted') {
    return
  }

  entries.set(sessionId, { kind })
  const authSessionId = currentAuthSessionId()

  if (authSessionId) {
    void backendApi()
      .sessionHistory.remove(sessionId, authSessionId)
      .catch(error => {
        log.warn('session-history', 'remove history failed:', error)
      })
  }
}

export function invalidateSessionHistory(sessionId: string): void {
  discardHistory(sessionId, 'invalidated')
}

export function forgetSessionHistory(sessionId: string): void {
  discardHistory(sessionId, 'deleted')
}

registerStorageClearHandler(() => {
  entries.clear()
  syncs.clear()
})
