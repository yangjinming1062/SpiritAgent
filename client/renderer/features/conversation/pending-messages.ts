import { onMount } from 'nanostores'

import { captureAuthScope } from '@/shared/lib/authed-api'
import { log } from '@/shared/lib/log'
import { requestResource } from '@/shared/lib/resource-request'
import { accountStorageKey, definePersistedAtom, registerStorageClearHandler, storedJson } from '@/shared/lib/storage'

import { type InboxEntry, isNewMessage, loadCompanionInbox } from '../../../../shared/companion-inbox'
import { compareResourceIds, isResourceId } from '../../../../shared/resource-id'

import {
  advanceChatReadBoundary,
  advanceSessionReadBoundary,
  isChatReadStorageKey,
  isProactiveUnread
} from './chat-read'
import { conversationRuntimes } from './chat-store'
import { setCompanionSessionId } from './conversation-state'

interface PendingMessage {
  sessionId: string
  // 快照只提供未读位置，首次实际到达的事件才有预览正文。
  text?: string
  messageId?: string
  silent?: boolean
}

function isPendingList(value: unknown): value is PendingMessage[] {
  return (
    Array.isArray(value) &&
    value.every(
      item =>
        typeof item?.sessionId === 'string' &&
        (item.messageId === undefined
          ? typeof item.text === 'string'
          : isResourceId(item.messageId) && (item.text === undefined || typeof item.text === 'string'))
    )
  )
}

const PENDING_KEY = 'da.companion.pendingMessages'

function unreadPending(item: PendingMessage): boolean {
  return !item.messageId || isProactiveUnread(item.sessionId, item.messageId)
}

export const pendingMessages = definePersistedAtom<PendingMessage[]>({
  key: PENDING_KEY,
  fallback: [],
  normalize: value =>
    isPendingList(value)
      ? value.filter(unreadPending).map(item => (item.messageId ? { ...item, silent: true } : item))
      : []
})

const received = new Map<string, string>()
registerStorageClearHandler(() => received.clear())

type InboxPosition = Pick<InboxEntry, 'session_id' | 'message_id'>

export function rememberProactiveMessage(entry: InboxPosition, text: string, silent: boolean): boolean {
  if (
    !isProactiveUnread(entry.session_id, entry.message_id) ||
    !isNewMessage(entry.message_id, received.get(entry.session_id))
  ) {
    return false
  }

  received.set(entry.session_id, entry.message_id)
  const current = pendingMessages.get()
  const prior = current.find(item => item.sessionId === entry.session_id && item.messageId)

  if (prior?.messageId && compareResourceIds(entry.message_id, prior.messageId) < 0) {
    return false
  }

  if (prior?.messageId === entry.message_id && prior.text !== undefined) {
    return !silent && !prior.silent
  }

  pendingMessages.set([
    ...current.filter(item => item !== prior),
    {
      sessionId: entry.session_id,
      messageId: entry.message_id,
      text,
      silent
    }
  ])

  return !silent
}

export function silenceInboxPreviews(): void {
  const current = pendingMessages.get()

  if (current.some(item => item.messageId && !item.silent)) {
    pendingMessages.set(current.map(item => (item.messageId ? { ...item, silent: true } : item)))
  }
}

export async function recoverCompanionInbox(isCurrent: () => boolean): Promise<void> {
  const before = new Map(
    pendingMessages
      .get()
      .filter(item => item.messageId)
      .map(item => [item.sessionId, item.messageId])
  )

  const entries = await loadCompanionInbox(cursor =>
    requestResource('sessions.get_companion_inbox', { query: { cursor } })
  )

  if (!isCurrent()) {
    return
  }

  const latest = new Map(entries.map(entry => [entry.session_id, entry]))
  const current = pendingMessages.get()

  const next = current.filter(item => {
    if (!item.messageId || before.get(item.sessionId) !== item.messageId) {
      return true
    }

    const entry = latest.get(item.sessionId)

    return entry && item.messageId === entry.message_id && unreadPending(item)
  })

  const positions = new Map(next.flatMap((item, index) => (item.messageId ? [[item.sessionId, index] as const] : [])))

  for (const entry of entries) {
    if (entry.is_main) {
      setCompanionSessionId(entry.session_id)
    }

    const index = positions.get(entry.session_id)

    if (
      isProactiveUnread(entry.session_id, entry.message_id) &&
      isNewMessage(entry.message_id, index === undefined ? undefined : next[index].messageId)
    ) {
      const note = { sessionId: entry.session_id, messageId: entry.message_id, silent: true }

      if (index === undefined) {
        next.push(note)
      } else {
        next[index] = note
      }
    }
  }

  if (next.length !== current.length || next.some((entry, index) => entry !== current[index])) {
    pendingMessages.set(next)
  }
}

export function markProactiveRead(sessionId: string, messageId: string): void {
  advanceSessionReadBoundary(sessionId, messageId)
  const current = pendingMessages.get()

  const remaining = current.filter(
    item => item.sessionId !== sessionId || !item.messageId || compareResourceIds(item.messageId, messageId) > 0
  )

  if (remaining.length !== current.length) {
    pendingMessages.set(remaining)
  }
}

export function rememberPendingMessage(sessionId: string, text: string): void {
  pendingMessages.set([
    ...pendingMessages.get().filter(item => item.sessionId !== sessionId || item.messageId),
    { sessionId, text }
  ])
}

export function consumePendingMessages(sessionId: string): void {
  pendingMessages.set(pendingMessages.get().filter(item => item.sessionId !== sessionId || item.messageId))
}

/** 一键已读确认全部待读通知；持久化写入，其他窗口与精灵经 storage 事件同步。 */
export async function markAllConversationsRead(): Promise<void> {
  const isCurrent = captureAuthScope()

  if (!isCurrent) {
    return
  }

  // 本地已知的消息可立即确认；服务端水位同时覆盖尚未分页载入的历史。
  const known = [
    ...pendingMessages.get().map(item => item.messageId),
    ...conversationRuntimes().flatMap(runtime => runtime.$chatMessageList.get().map(item => item.backendMessageId))
  ]

  let latest: string | undefined

  for (const id of known) {
    if (id && isNewMessage(id, latest)) {
      latest = id
    }
  }

  advanceChatReadBoundary(latest)
  pendingMessages.set([])

  try {
    const { message_id } = await requestResource('sessions.get_read_boundary')

    if (isCurrent() && message_id) {
      advanceChatReadBoundary(message_id)
      const current = pendingMessages.get()
      const remaining = current.filter(item => !item.messageId || isNewMessage(item.messageId, message_id))

      if (current.length !== remaining.length) {
        pendingMessages.set(remaining)
      }
    }
  } catch (error) {
    if (isCurrent()) {
      log.warn('chat-read', 'Could not confirm unread messages beyond the local history', error)
    }
  }
}

onMount(pendingMessages.$atom, () => {
  const refresh = (event: StorageEvent): void => {
    if (event.key === null || event.key === accountStorageKey(PENDING_KEY)) {
      // 事件可能晚于其他窗口的新写入，以当前存储内容和阅读位置为准。
      pendingMessages.$atom.set(storedJson<PendingMessage[]>(PENDING_KEY, [], isPendingList).filter(unreadPending))
    } else if (isChatReadStorageKey(event.key)) {
      const current = pendingMessages.get()
      const remaining = current.filter(unreadPending)

      if (remaining.length !== current.length) {
        pendingMessages.$atom.set(remaining)
      }
    }
  }

  window.addEventListener('storage', refresh)

  return () => window.removeEventListener('storage', refresh)
})
