import { captureAuthScope } from '@/shared/lib/authed-api'
import { ipcErrorStatus } from '@/shared/lib/ipc-error'
import { requestResource } from '@/shared/lib/resource-request'
import { notify, notifyError } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'
import type { SessionInfo, SessionSnapshot } from '@protocol'

import { validHistoryMessages, validUndoAnchor } from '../../../../../shared/message-content'
import { isResourceId } from '../../../../../shared/resource-id'
import { $chatSessionId, findConversationRuntime } from '../chat-store'
import { returnUndoAnchor } from '../conversation-state'
import { rememberFullHistory } from '../session-history-cache'

import { onSessionListChanged } from './events'
import { fetchSessions } from './list'
import { openMainSession, switchSession } from './selection'
import { findSessionInfo, sessionLists, sessionTokens, TITLE_MAX_CHARS } from './state'

const $sessions = sessionLists.sessions.rows

type SessionPatch = { archived: boolean } | { pinned: boolean } | { title: string }

function updateSession(id: string, change: Partial<Pick<SessionInfo, 'title' | 'archived' | 'pinned'>>): void {
  for (const { rows } of Object.values(sessionLists)) {
    const list = rows.get()
    const i = list.findIndex(row => row.id === id)

    if (i >= 0) {
      rows.set(list.with(i, { ...list[i], ...change }))
    }
  }
}

async function patchSession(id: string, body: SessionPatch): Promise<void> {
  const current = captureAuthScope()

  if (!current) {
    return
  }

  const previous = findSessionInfo(id)?.title ?? null

  if ('title' in body) {
    if (!body.title || body.title === previous) {
      return
    }

    updateSession(id, body)
  }

  try {
    const result = await requestResource('sessions.patch_session', { path: { session_id: id }, body })

    if (result?.session_id !== id) {
      throw new Error(getStrings().common.operationFailed)
    }
  } catch (error) {
    if (!current()) {
      return
    }

    if ('title' in body) {
      if (findSessionInfo(id)?.title !== body.title) {
        return
      }

      updateSession(id, { title: previous })
      const t = getStrings().chat.sessionRename
      notify({ kind: 'error', message: ipcErrorStatus(error) === 403 ? t.forbidden : t.failed })
    } else {
      notifyError(error, getStrings().common.operationFailed)
    }

    return
  }

  if (!current()) {
    return
  }

  if (!('title' in body)) {
    updateSession(id, body)
  }

  if ('archived' in body) {
    const { rows } = body.archived ? sessionLists.sessions : sessionLists.archived
    rows.set(rows.get().filter(row => row.id !== id))

    if (body.archived && $chatSessionId.get() === id) {
      void openMainSession()
    }
  }

  onSessionListChanged({ session_id: id })
}

export const renameSession = (id: string, title: string) =>
  patchSession(id, { title: title.trim().slice(0, TITLE_MAX_CHARS) })
export const pinSession = (id: string, pinned: boolean) => patchSession(id, { pinned })
export const archiveSession = (id: string, archived: boolean) => patchSession(id, { archived })

function forkSessionInfo(sourceSessionId: string, res: SessionSnapshot): SessionInfo {
  const source = findSessionInfo(sourceSessionId)
  const now = Date.now()

  return {
    archived: false,
    id: res.session_id,
    kind: res.info.kind,
    last_active: now,
    message_count: res.message_count,
    pinned: false,
    preview: null,
    started_at: now,
    system_preset_icon_key: source?.system_preset_icon_key ?? null,
    system_preset_id: source?.system_preset_id ?? null,
    title: source?.title ?? null
  }
}

async function createSession(
  source: { preset: string } | { session: string; message: string }
): Promise<string | null> {
  const current = captureAuthScope()

  if (!current) {
    return null
  }

  const token = ++sessionTokens.navigation

  try {
    const result =
      'preset' in source
        ? await requestResource('sessions.create_session', { body: { system_preset_id: source.preset } })
        : await requestResource('sessions.fork_session', {
            path: { session_id: source.session },
            body: { source_message_id: source.message }
          })

    if (!current()) {
      return null
    }

    const id = result?.session_id

    if (!isResourceId(id) || ('session' in source && id === source.session)) {
      throw new Error(getStrings().common.operationFailed)
    }

    // 创建已提交。读取失败的重试只再请求此会话的快照。
    if (token === sessionTokens.navigation) {
      const snapshot = await switchSession(id)

      if (!current()) {
        return null
      }

      if (snapshot && 'session' in source && !$sessions.get().some(row => row.id === id)) {
        $sessions.set([forkSessionInfo(source.session, snapshot), ...$sessions.get()])
      }
    }

    void fetchSessions()

    return id
  } catch (error) {
    if (current()) {
      notifyError(error, 'preset' in source ? getStrings().common.operationFailed : getStrings().chat.fork.failed)
    }

    return null
  }
}

export const createNewSession = (preset: string) => createSession({ preset })
export const forkConversation = (session: string, message: string) => createSession({ session, message })

export async function undoToMessage(sessionId: string, sourceMessageId: string): Promise<void> {
  const current = captureAuthScope()

  if (!current) {
    return
  }

  const result = await requestResource('sessions.undo', {
    path: { session_id: sessionId },
    body: { source_message_id: sourceMessageId, confirmed: true }
  })

  if (!current()) {
    return
  }

  const { anchor, messages } = result

  if (result.session_id !== sessionId || !validUndoAnchor(anchor) || !validHistoryMessages(messages)) {
    throw new Error(getStrings().chat.undo.failed)
  }

  returnUndoAnchor(sessionId, anchor)
  rememberFullHistory(sessionId, messages)
  const runtime = findConversationRuntime(sessionId)
  runtime?.forgetDeletedVoiceMessages(messages)
  runtime?.hydrateChatMessages(messages)
}

export async function deleteSession(id: string): Promise<void> {
  const current = captureAuthScope()

  if (!current) {
    return
  }

  try {
    const result = await requestResource('sessions.delete_session', { path: { session_id: id } })

    if (result?.ok !== true) {
      throw new Error(getStrings().common.operationFailed)
    }

    if (current()) {
      onSessionListChanged({ session_id: id, deleted: true })
    }
  } catch (error) {
    if (current()) {
      notifyError(error, getStrings().common.operationFailed)
    }
  }
}
