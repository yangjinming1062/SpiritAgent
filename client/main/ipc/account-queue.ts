import fsp from 'node:fs/promises'

const clearKey = Symbol('clear')
type Key = string | typeof clearKey

// 同一账户按文件串行。清理立即换队列，等旧队列结束再删目录，新任务等待清理。
export function createAccountQueue() {
  const accounts = new Map<string, Map<Key, Promise<unknown>>>()

  async function enqueue<T>(accountId: string, key: Key, task: (isCurrent: () => boolean) => Promise<T>): Promise<T> {
    const previous = accounts.get(accountId)
    const queue = previous && key !== clearKey ? previous : new Map<Key, Promise<unknown>>()
    const wait = key === clearKey ? (previous?.values() ?? []) : [queue.get(key), queue.get(clearKey)]
    const current = () => accounts.get(accountId) === queue
    const run = Promise.allSettled(wait).then(() => task(current))
    queue.set(key, run)
    accounts.set(accountId, queue)

    try {
      return await run
    } finally {
      if (queue.get(key) === run) {
        queue.delete(key)

        if (current() && !queue.size) {
          accounts.delete(accountId)
        }
      }
    }
  }

  return {
    enqueue,
    clear: (accountId: string, dir: string) =>
      enqueue(accountId, clearKey, () => fsp.rm(dir, { force: true, recursive: true })),
    flush: async () => {
      await Promise.allSettled([...accounts.values()].flatMap(queue => [...queue.values()]))
    }
  }
}
