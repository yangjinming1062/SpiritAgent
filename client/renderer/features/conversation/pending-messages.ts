import { computed, onMount } from 'nanostores'

import { captureAuthScope } from '@/shared/lib/authed-api'
import { log } from '@/shared/lib/log'
import { requestResource } from '@/shared/lib/resource-request'
import { accountStorageKey, definePersistedAtom, registerStorageClearHandler, storedJson } from '@/shared/lib/storage'
import { notify } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'

import {
  type InboxEntry,
  isNewMessage,
  loadCompanionInbox,
  type MediaDeliveryPosition,
  readMediaDelivery
} from '../../../../shared/companion-inbox'
import { compareResourceIds, isResourceId } from '../../../../shared/resource-id'

import {
  advanceChatReadBoundary,
  advanceSessionReadBoundary,
  isChatReadStorageKey,
  isProactiveUnread
} from './chat-read'
import { conversationRuntimes, findConversationRuntime } from './chat-store'
import { setCompanionSessionId } from './conversation-state'
import { pendingReplyText } from './pending-reply'

interface PendingMessage {
  sessionId: string
  // 快照只提供未读位置，首次实际到达的事件才有预览正文。
  text?: string
  messageId?: string
  inboxPosition?: string
  silent?: boolean
}

function isPendingList(value: unknown): value is PendingMessage[] {
  return (
    Array.isArray(value) &&
    value.every(
      item =>
        isResourceId(item?.sessionId) &&
        (item.inboxPosition === undefined || isResourceId(item.inboxPosition)) &&
        (item.messageId === undefined
          ? typeof item.text === 'string'
          : isResourceId(item.messageId) && (item.text === undefined || typeof item.text === 'string'))
    )
  )
}

const PENDING_KEY = 'da.companion.pendingMessages'

function pendingPosition(item: PendingMessage): string | undefined {
  return item.inboxPosition ?? item.messageId
}

function unreadPending(item: PendingMessage): boolean {
  const position = pendingPosition(item)

  return !position || isProactiveUnread(item.sessionId, position)
}

export const pendingMessages = definePersistedAtom<PendingMessage[]>({
  key: PENDING_KEY,
  fallback: [],
  normalize: value =>
    isPendingList(value)
      ? value.filter(unreadPending).map(item => (item.messageId ? { ...item, silent: true } : item))
      : []
})

export const $pendingSessionIds = computed(pendingMessages.$atom, notes => new Set(notes.map(note => note.sessionId)))

const received = new Map<string, string>()
const deliveries = new Map<string, { current: () => boolean; promise: Promise<boolean> }>()
registerStorageClearHandler(() => {
  received.clear()
  deliveries.clear()
})

type InboxPosition = Pick<InboxEntry, 'session_id' | 'message_id'> & { inbox_position?: string }

export function syncMediaDelivery(entry: MediaDeliveryPosition): Promise<boolean> {
  const key = [entry.session_id, entry.message_id, entry.inbox_position].join(':')
  const pending = deliveries.get(key)

  if (pending?.current()) {
    return pending.promise
  }

  const current = captureAuthScope()

  if (!current) {
    return Promise.resolve(false)
  }

  const promise = loadMediaDelivery(entry, current).finally(() => {
    if (deliveries.get(key)?.promise === promise) {
      deliveries.delete(key)
    }
  })

  deliveries.set(key, { promise, current })

  return promise
}

async function loadMediaDelivery(entry: MediaDeliveryPosition, current: () => boolean): Promise<boolean> {
  const { session_id, message_id, inbox_position } = entry
  const revision = () => (current() ? (findConversationRuntime(session_id)?.historyRevision() ?? 0) : undefined)

  try {
    const message = await readMediaDelivery(
      inbox_position,
      async () => {
        const value = await requestResource('sessions.get_session_message', { path: { session_id, message_id } })

        if (value !== null && value?.id !== message_id) {
          throw new Error('Unexpected message id')
        }

        return value
      },
      revision
    )

    if (!current()) {
      return false
    }

    if (!message?.inbox_position) {
      const notes = pendingMessages.get()

      const remaining = notes.filter(
        note =>
          note.sessionId !== session_id || note.messageId !== message_id || pendingPosition(note) !== inbox_position
      )

      if (remaining.length !== notes.length) {
        pendingMessages.set(remaining)
      }

      return false
    }

    findConversationRuntime(session_id)?.mergeHistoryPage([message])

    const summary =
      message.content_type === 'companion_reply'
        ? pendingReplyText(undefined, message.bubbles).pending
        : (message.content ?? '')

    rememberProactiveMessage({ session_id, message_id, inbox_position: message.inbox_position }, summary, true)

    return true
  } catch (error) {
    if (current()) {
      rememberProactiveMessage(entry, undefined, true)
      log.warn('chat-delivery', 'Could not read a media update', error)
    }

    return false
  }
}

export function rememberProactiveMessage(entry: InboxPosition, text: string | undefined, silent: boolean): boolean {
  const position = entry.inbox_position ?? entry.message_id

  if (!isProactiveUnread(entry.session_id, position) || !isNewMessage(position, received.get(entry.session_id))) {
    return false
  }

  if (text !== undefined) {
    received.set(entry.session_id, position)
  }

  const current = pendingMessages.get()
  const prior = current.find(item => item.sessionId === entry.session_id && item.messageId)

  const priorPosition = prior && pendingPosition(prior)

  if (priorPosition && compareResourceIds(position, priorPosition) < 0) {
    return false
  }

  if (priorPosition === position && prior?.text !== undefined) {
    return !silent && !prior.silent
  }

  pendingMessages.set([
    ...current.filter(item => item !== prior),
    {
      sessionId: entry.session_id,
      messageId: entry.message_id,
      inboxPosition: position,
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
      .map(item => [item.sessionId, pendingPosition(item)])
  )

  const entries = await loadCompanionInbox(
    cursor => requestResource('sessions.get_companion_inbox', { query: { cursor } }),
    isCurrent
  )

  if (!isCurrent()) {
    return
  }

  const latest = new Map(entries.map(entry => [entry.session_id, entry]))
  const current = pendingMessages.get()

  const next = current.filter(item => {
    if (!item.messageId || before.get(item.sessionId) !== pendingPosition(item)) {
      return true
    }

    const entry = latest.get(item.sessionId)

    // 撤回可使最新消息改为另一条。相同消息只接受递增的投递位置。
    return (
      entry?.message_id === item.messageId &&
      compareResourceIds(item.inboxPosition ?? item.messageId, entry.inbox_position) >= 0 &&
      unreadPending(item)
    )
  })

  const positions = new Map(next.flatMap((item, index) => (item.messageId ? [[item.sessionId, index] as const] : [])))

  for (const entry of entries) {
    if (entry.is_main) {
      setCompanionSessionId(entry.session_id)
    }

    const index = positions.get(entry.session_id)

    const position = entry.inbox_position ?? entry.message_id

    if (
      isProactiveUnread(entry.session_id, position) &&
      isNewMessage(position, index === undefined ? undefined : pendingPosition(next[index]))
    ) {
      const note = { sessionId: entry.session_id, messageId: entry.message_id, inboxPosition: position, silent: true }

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

export function markProactiveRead(sessionId: string, position: string): void {
  advanceSessionReadBoundary(sessionId, position)
  const current = pendingMessages.get()

  const remaining = current.filter(
    item =>
      item.sessionId !== sessionId || !item.messageId || isNewMessage(item.inboxPosition ?? item.messageId, position)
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

  let latest: string | undefined

  function include(id: string | undefined) {
    if (id && isNewMessage(id, latest)) {
      latest = id
    }
  }

  for (const item of pendingMessages.get()) {
    include(pendingPosition(item))
  }

  for (const runtime of conversationRuntimes()) {
    for (const item of runtime.$chatMessageList.get()) {
      include(item.inboxPosition ?? item.backendMessageId)
    }
  }

  advanceChatReadBoundary(latest)
  pendingMessages.set([])

  try {
    const boundary = await requestResource('sessions.get_read_boundary')

    if (!isCurrent()) {
      return
    }

    const position = boundary.inbox_position ?? boundary.message_id

    if (position === null) {
      return
    }

    if (!isResourceId(position)) {
      throw new Error('Invalid read boundary')
    }

    // 用户点击后才收到的通知不在本次确认范围内。
    if (
      !pendingMessages.get().some(item => {
        const id = pendingPosition(item)

        return id && !isNewMessage(id, position)
      })
    ) {
      advanceChatReadBoundary(position)
    }
  } catch (error) {
    if (isCurrent()) {
      log.warn('chat-read', 'Could not confirm unread messages beyond the local history', error)
      notify({ kind: 'warning', message: getStrings().chat.nav.readFailed })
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
