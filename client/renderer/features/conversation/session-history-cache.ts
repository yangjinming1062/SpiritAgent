import { log } from '@/shared/lib/log'
import { requestResource } from '@/shared/lib/resource-request'
import { currentClearEpoch, registerStorageClearHandler } from '@/shared/lib/storage'
import { backendApi } from '@/shared/platform/desktop'
import { $auth } from '@/shared/store/auth'
import type { SessionMessage, SessionRuntimeInfo, SessionSnapshot } from '@protocol'

const PERSIST_DEBOUNCE_MS = 800

type HistoryEntry = { revision: number } & (
  | {
      kind: 'available'
      info?: SessionRuntimeInfo
      messages?: SessionMessage[]
      replayReadId?: number
      timer?: ReturnType<typeof setTimeout>
    }
  | { kind: 'invalidated'; info?: SessionRuntimeInfo }
  | { kind: 'deleted' }
)

interface HistoryRequest {
  sessionId: string
  request: () => Promise<SessionSnapshot>
}

interface PendingHistorySync {
  authSessionId: string
  epoch: number
  revision: number
  promise: Promise<SessionSnapshot>
}

const entries = new Map<string, HistoryEntry>()
const syncs = new Map<string, PendingHistorySync>()

export class SessionHistoryChangedError extends Error {
  constructor() {
    super('Session history changed while synchronizing')
    this.name = 'SessionHistoryChangedError'
  }
}

function currentAuthSessionId(): null | string {
  const auth = $auth.get()

  return auth.kind === 'authenticated' ? auth.snapshot.sessionId : null
}

function getEntry(sessionId: string): HistoryEntry {
  const entry = entries.get(sessionId) ?? { kind: 'available', revision: 0 }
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

    if (current === entry && !entry.messages && snap) {
      entry.info = snap.info
      entry.messages = snap.messages
    }

    return readEntry(current)
  } catch (error) {
    log.warn('session-history', 'load local history failed:', error)

    return null
  }
}

function writeHistory(
  sessionId: string,
  messages: SessionMessage[],
  { info, replayReadId }: { info?: SessionRuntimeInfo; replayReadId?: number } = {}
): void {
  const previous = getEntry(sessionId)

  if (previous.kind === 'deleted') {
    return
  }

  if (previous.kind === 'available') {
    clearTimeout(previous.timer)
  }

  const snapshot = { info: info ?? previous.info, messages: [...messages] }
  const revision = replayReadId === undefined ? previous.revision + 1 : previous.revision
  const entry: HistoryEntry = { kind: 'available', revision, replayReadId, ...snapshot }
  entries.set(sessionId, entry)

  if (!currentAuthSessionId()) {
    return
  }

  entry.timer = setTimeout(() => {
    const authSessionId = currentAuthSessionId()

    if (authSessionId && entries.get(sessionId) === entry) {
      void backendApi()
        .sessionHistory.save(sessionId, snapshot, authSessionId)
        .catch(error => {
          log.warn('session-history', 'persist failed:', error)
        })
    }
  }, PERSIST_DEBOUNCE_MS)
}

export function rememberSessionSnapshot(snapshot: SessionSnapshot): void {
  const pending = syncs.get(snapshot.session_id)

  if (
    pending &&
    pending.authSessionId === currentAuthSessionId() &&
    pending.epoch === currentClearEpoch() &&
    pending.revision !== entries.get(snapshot.session_id)?.revision
  ) {
    return
  }

  writeHistory(snapshot.session_id, snapshot.messages, { info: snapshot.info, replayReadId: snapshot.snapshot_read_id })
}

export function rememberFullHistory(
  sessionId: string,
  messages: SessionMessage[],
  opts?: { info?: SessionRuntimeInfo }
): void {
  // 迟到的业务事件可能早于语音、媒体失效或整段删除。只有重新读取服务端快照才能解除失效。
  if (getEntry(sessionId).kind === 'available') {
    writeHistory(sessionId, messages, opts)
  }
}

export function requestSessionSnapshot(sessionId: string): Promise<SessionSnapshot> {
  return requestResource('sessions.snapshot', { path: { session_id: sessionId } })
}

export function syncSessionHistory(params: HistoryRequest): Promise<SessionSnapshot> {
  const epoch = currentClearEpoch()
  const authSessionId = currentAuthSessionId()
  const entry = getEntry(params.sessionId)

  if (!authSessionId || entry.kind === 'deleted') {
    return Promise.reject(new SessionHistoryChangedError())
  }

  // 同一窗口的重叠请求共用重试，否则后启动的请求可能接受网关共用的旧读取。
  const pending = syncs.get(params.sessionId)

  if (pending?.authSessionId === authSessionId && pending.epoch === epoch) {
    return pending.promise
  }

  const sync: PendingHistorySync = {
    authSessionId,
    epoch,
    revision: entry.revision,
    promise: Promise.resolve()
      .then(() => synchronizeHistory(params, sync))
      .finally(() => {
        if (syncs.get(params.sessionId) === sync) {
          syncs.delete(params.sessionId)
        }
      })
  }

  syncs.set(params.sessionId, sync)

  return sync.promise
}

async function synchronizeHistory(params: HistoryRequest, sync: PendingHistorySync): Promise<SessionSnapshot> {
  const isCurrent = (): boolean => sync.epoch === currentClearEpoch() && currentAuthSessionId() === sync.authSessionId
  let rejectedReadId = 0

  for (let attempt = 0; attempt < 3 && isCurrent(); attempt++) {
    const entry = getEntry(params.sessionId)

    if (entry.kind === 'deleted') {
      break
    }

    sync.revision = entry.revision
    const result = await params.request()

    if (!isCurrent()) {
      break
    }

    if (result.session_id !== params.sessionId) {
      throw new Error('History snapshot belongs to a different session')
    }

    const current = entries.get(params.sessionId)
    const readId = result.snapshot_read_id

    // 网关先广播快照再返回同一次读取。期间发生业务更新或失效时仍须重取。
    const appliedByReplay = readId !== undefined && current?.kind === 'available' && current.replayReadId === readId

    const unchanged = entry === current || (appliedByReplay && current.revision === entry.revision)

    if (unchanged && (readId === undefined || readId > rejectedReadId)) {
      return result
    }

    // 网关可能合并重叠请求，重试只接受未被本次同步拒绝过的读取。
    if (readId !== undefined) {
      rejectedReadId = Math.max(rejectedReadId, readId)
    }
  }

  throw new SessionHistoryChangedError()
}

function discardHistory(sessionId: string, kind: 'invalidated' | 'deleted'): void {
  const previous = getEntry(sessionId)

  if (previous.kind === 'deleted') {
    return
  }

  if (previous.kind === 'available') {
    clearTimeout(previous.timer)
  }

  const revision = previous.revision + 1
  entries.set(sessionId, kind === 'deleted' ? { kind, revision } : { kind, revision, info: previous.info })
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
  for (const entry of entries.values()) {
    if (entry.kind === 'available') {
      clearTimeout(entry.timer)
    }
  }

  entries.clear()
  syncs.clear()
})
