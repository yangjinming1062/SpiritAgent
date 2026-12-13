import type { ApiSchemas } from './api.generated'
import { validHistoryMessages } from './message-content'
import type { SessionMessage } from './protocol'
import { compareResourceIds, isResourceId, isResourceIdAtLeast } from './resource-id'
import { isTimestampMs } from './validation'

export type InboxEntry = ApiSchemas['CompanionInboxEntry']
type InboxPage = ApiSchemas['CompanionInboxPage']
export type MediaDeliveryPosition = Pick<InboxEntry, 'session_id' | 'message_id' | 'inbox_position'>

export function focusMediaDelivery(root: HTMLElement | null, messageId: string, position: string): boolean {
  const target = root?.querySelector<HTMLElement>(
    `[data-quote-message="${CSS.escape(messageId)}"][data-inbox-position]`
  )
  if (!target || !isResourceIdAtLeast(target.dataset.inboxPosition, position)) {
    return false
  }
  target.scrollIntoView({ block: 'center' })
  target.tabIndex = -1
  target.focus({ preventScroll: true })
  return true
}

/** 读取期间撤回或编辑会改变归属。只有同一版本的明确空响应才能清除未读。 */
export async function readMediaDelivery(
  position: string,
  read: () => Promise<SessionMessage | null>,
  historyRevision: () => number | undefined
): Promise<SessionMessage | null> {
  let revision = historyRevision()
  for (let attempt = 0; attempt < 3; attempt++) {
    if (revision === undefined) {
      return null
    }
    const message = await read()
    const current = historyRevision()
    if (current === undefined) {
      return null
    }
    if (current === revision) {
      if (message === null) {
        return null
      }
      if (!validHistoryMessages([message])) {
        throw new Error('媒体消息内容无效')
      }
      if (isResourceIdAtLeast(message.inbox_position, position)) {
        return message
      }
    }
    revision = current
  }
  throw new Error('媒体消息正在更新，请重试')
}

export async function loadCompanionInbox(
  readPage: (cursor: string | null) => Promise<InboxPage>,
  current = () => true
): Promise<InboxEntry[]> {
  const entries: InboxEntry[] = []
  let cursor: string | null = null
  do {
    if (!current()) {
      return []
    }
    const page = await readPage(cursor)
    let previous: string | null = cursor
    if (!Array.isArray(page?.entries)) {
      throw new Error('未读消息列表无效')
    }
    for (const entry of page.entries) {
      if (
        !isResourceId(entry?.session_id) ||
        (previous !== null && compareResourceIds(entry.session_id, previous) <= 0) ||
        !isResourceId(entry.message_id) ||
        !isResourceId(entry.inbox_position) ||
        compareResourceIds(entry.inbox_position, entry.message_id) < 0 ||
        typeof entry.is_main !== 'boolean' ||
        typeof entry.archived !== 'boolean' ||
        !isTimestampMs(entry.timestamp) ||
        (entry.title !== null && typeof entry.title !== 'string')
      ) {
        throw new Error('未读消息位置无效')
      }
      entries.push(entry)
      previous = entry.session_id
    }
    cursor = page.next_cursor
    if (cursor !== null && (!page.entries.length || cursor !== previous)) {
      throw new Error('未读消息分页无效')
    }
  } while (cursor !== null)
  return entries
}

export function isNewMessage(id: string, readId: string | undefined): boolean {
  return !readId || compareResourceIds(id, readId) > 0
}

/** 每段会话单独落盘，桌面多窗和手机多标签页可以分别确认各自读到的位置。 */
export function createInboxReadPositions(
  prefix: () => string | null,
  onStorageError?: (operation: 'read' | 'write', error: unknown) => void
) {
  const memory = new Map<string, string>()
  function get(sessionId: string): string | undefined {
    const scope = prefix()
    if (!scope) {
      return undefined
    }
    const key = `${scope}:${sessionId}`
    try {
      const stored = localStorage.getItem(key)
      if (isResourceId(stored) && isNewMessage(stored, memory.get(key))) {
        memory.set(key, stored)
      }
    } catch (error) {
      onStorageError?.('read', error)
    }
    return memory.get(key)
  }
  function advance(sessionId: string, id: string): boolean {
    const scope = prefix()
    if (!scope || !isResourceId(id) || !isNewMessage(id, get(sessionId))) {
      return false
    }
    const key = `${scope}:${sessionId}`
    memory.set(key, id)
    try {
      localStorage.setItem(key, id)
    } catch (error) {
      onStorageError?.('write', error)
    }
    return true
  }
  return { get, advance, clear: () => memory.clear() }
}

/** 只有原消息进入可读区域才推进设备水位；回源时特别避免把刚收到、尚未显示的消息清掉。 */
export function observeProactiveMessages(root: HTMLElement, onRead: (id: string) => void): () => void {
  let stopped = false
  const observer = new IntersectionObserver(
    entries => {
      if (stopped || document.visibilityState !== 'visible' || !root.isConnected || root.closest('[inert]')) {
        return
      }
      let newest: string | undefined
      for (const { isIntersecting, intersectionRect, target } of entries) {
        if (!(target instanceof HTMLElement) || !root.contains(target)) {
          continue
        }
        const id = target.dataset.inboxPosition
        if (isIntersecting && intersectionRect.height > 0 && isResourceId(id) && isNewMessage(id, newest)) {
          newest = id
        }
      }
      if (newest) {
        onRead(newest)
      }
    },
    { root }
  )
  const observe = (): void => {
    observer.disconnect()
    if (document.visibilityState === 'visible') {
      root.querySelectorAll('[data-inbox-position]').forEach(row => observer.observe(row))
    }
  }
  observe()
  document.addEventListener('visibilitychange', observe)
  return () => {
    stopped = true
    observer.disconnect()
    document.removeEventListener('visibilitychange', observe)
  }
}
