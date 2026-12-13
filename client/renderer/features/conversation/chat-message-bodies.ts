import { atom, type WritableAtom } from 'nanostores'

import type { ChatMessageBody, ChatMessageListItem } from './chat-runtime-types'

/** 正文按气泡 ID 更新。顺序和全局投影不订阅稳定流式正文。 */
export function createChatMessageBodies($list: WritableAtom<ChatMessageListItem[]>) {
  let bodies: Record<string, ChatMessageBody> = {}
  const listeners = new Map<string, Set<() => void>>()
  const $revision = atom(0)
  const $structureRevision = atom(0)

  function update(id: string, body: ChatMessageBody | undefined, structureChanged: boolean): void {
    if (body === bodies[id]) {
      return
    }

    if (body === undefined) {
      delete bodies[id]
    } else {
      bodies[id] = body
    }

    $revision.set($revision.get() + 1)

    if (structureChanged) {
      $structureRevision.set($structureRevision.get() + 1)
    }

    listeners.get(id)?.forEach(listener => listener())
  }

  function replaceRows(items: ChatMessageListItem[], next: Record<string, ChatMessageBody>): void {
    const previous = bodies
    const list = $list.get()

    if (items.length === list.length && items.every((row, i) => row === list[i] && next[row.id] === previous[row.id])) {
      return
    }

    bodies = next
    $list.set(items)

    for (const [id, subscriptions] of listeners) {
      if (previous[id] !== bodies[id]) {
        subscriptions.forEach(listener => listener())
      }
    }
  }

  function patchRows(
    items: ChatMessageListItem[],
    added: Record<string, ChatMessageBody>,
    removed: Set<string> = new Set()
  ): void {
    for (const id of removed) {
      delete bodies[id]
    }

    Object.assign(bodies, added)
    $list.set(items)

    for (const id of removed) {
      if (!Object.hasOwn(added, id)) {
        listeners.get(id)?.forEach(listener => listener())
      }
    }

    for (const id of Object.keys(added)) {
      listeners.get(id)?.forEach(listener => listener())
    }
  }

  function listenKey(id: string, listener: () => void): () => void {
    let subscriptions = listeners.get(id)

    if (!subscriptions) {
      subscriptions = new Set()
      listeners.set(id, subscriptions)
    }

    const registered = subscriptions
    registered.add(listener)

    return () => {
      registered.delete(listener)

      if (registered.size === 0 && listeners.get(id) === registered) {
        listeners.delete(id)
      }
    }
  }

  return {
    $revision,
    $structureRevision,
    // get() 仅供同步读取，跨异步边界的历史对账须捕获一份快照。
    get: (): Readonly<Record<string, ChatMessageBody>> => bodies,
    read: (id: string): ChatMessageBody | undefined => bodies[id],
    snapshot: (): Record<string, ChatMessageBody> => ({ ...bodies }),
    replaceRows,
    patchRows,
    setKey: (id: string, body: ChatMessageBody | undefined) => update(id, body, true),
    setStreamedBody: (id: string, body: ChatMessageBody) => update(id, body, false),
    listenKey
  }
}

export type ChatMessageBodies = ReturnType<typeof createChatMessageBodies>
