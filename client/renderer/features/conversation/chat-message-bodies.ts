import { atom } from 'nanostores'

import type { ChatMessageBody } from './chat-runtime-types'

/** 正文按气泡 ID 更新。顺序和全局投影不订阅稳定流式正文。 */
export function createChatMessageBodies() {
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

  function set(next: Record<string, ChatMessageBody>): void {
    const previous = bodies
    bodies = { ...next }
    $revision.set($revision.get() + 1)
    $structureRevision.set($structureRevision.get() + 1)

    for (const [id, subscriptions] of listeners) {
      if (previous[id] !== bodies[id]) {
        subscriptions.forEach(listener => listener())
      }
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
    set,
    setKey: (id: string, body: ChatMessageBody | undefined) => update(id, body, true),
    setStreamedBody: (id: string, body: ChatMessageBody) => update(id, body, false),
    listenKey
  }
}

export type ChatMessageBodies = ReturnType<typeof createChatMessageBodies>
