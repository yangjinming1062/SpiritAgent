import type { ApiSchemas } from './api.generated'
import type { SessionMessage } from './protocol'
import { compareResourceIds, isResourceId, isResourceIdAtLeast } from './resource-id'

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

/** 回报事件只携带定位。历史改写与读取交错时重新取一次，删除或离开当前作用域即结束。 */
export async function readMediaDelivery(
  position: string,
  read: () => Promise<SessionMessage | null>,
  historyRevision: () => number | undefined
): Promise<SessionMessage | null> {
  let revision = historyRevision()
  while (revision !== undefined) {
    const message = await read()
    const current = historyRevision()
    if (!message || current === undefined || !isResourceIdAtLeast(message.inbox_position, position)) {
      return null
    }
    if (current === revision) {
      return message
    }
    revision = current
  }
  return null
}

export async function loadCompanionInbox(
  readPage: (cursor: string | null) => Promise<InboxPage>
): Promise<InboxEntry[]> {
  const entries: InboxEntry[] = []
  let cursor: string | null = null
  do {
    const page = await readPage(cursor)
    entries.push(...page.entries)
    cursor = page.next_cursor
  } while (cursor !== null)
  return entries
}

export function isNewMessage(id: string, readId: string | undefined): boolean {
  return !readId || compareResourceIds(id, readId) > 0
}

/** 每段会话单独落盘，桌面多窗和手机多标签页可以分别确认各自读到的位置。 */
export function createInboxReadPositions(prefix: () => string | null) {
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
    } catch {
      /* 禁用浏览器存储时仍可在当前页面确认已读。 */
    }
    return memory.get(key)
  }
  function advance(sessionId: string, id: string): boolean {
    const scope = prefix()
    if (!scope || !isNewMessage(id, get(sessionId))) {
      return false
    }
    const key = `${scope}:${sessionId}`
    memory.set(key, id)
    try {
      localStorage.setItem(key, id)
    } catch {
      /* 内存水位仍然有效。 */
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
