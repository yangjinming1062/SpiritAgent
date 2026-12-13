import { isRecord } from '../../../../shared/is-record'

import {
  accountStorageKey,
  currentClearEpoch,
  persistString,
  registerAccountCacheRemovalHandler,
  registerCompanionStorageKey,
  storageFailure
} from './storage'

interface CreationDraftImage {
  base64: string
  contentType: string
  previewUrl: string
}

const IMAGE_CACHE_KEY = registerCompanionStorageKey('da.creation.references.v1')
interface PendingWrite {
  next: CreationDraftImage | null | undefined
  task: Promise<void>
}
const pendingWrites = new Map<string, PendingWrite>()
const removingAccounts = new Set<string>()

// IndexedDB 的打开请求无法取消，超时后到达的连接也必须关闭。
function withImageStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const open = indexedDB.open('spiritagent_creation_drafts', 1)
    let transaction: IDBTransaction | undefined
    let stopped = false
    const timer = setTimeout(() => fail(new Error('Image cache timeout')), 10000)

    function fail(error: unknown) {
      if (stopped) {
        return
      }

      stopped = true
      clearTimeout(timer)
      reject(error)

      if (transaction) {
        try {
          transaction.abort()
        } catch {
          /* 已结算。 */
        }
      }
    }

    open.onupgradeneeded = () => open.result.createObjectStore('images')
    open.onerror = () => fail(open.error)
    open.onblocked = () => fail(new Error('Image cache blocked'))

    open.onsuccess = () => {
      const db = open.result

      try {
        if (stopped) {
          return
        }

        transaction = db.transaction('images', mode)
        const request = run(transaction.objectStore('images'))
        transaction.onabort = () => fail(transaction?.error)

        transaction.oncomplete = () => {
          stopped = true
          clearTimeout(timer)
          resolve(request.result)
        }
      } catch (error) {
        fail(error)
      } finally {
        db.close()
      }
    }
  })
}

// 同一槽位只需要最后一次选择，进行中的事务结束后再写入新值。
export function saveCreationDraftImage(slot: string, image: CreationDraftImage | null): Promise<void> {
  const accountKey = accountStorageKey(IMAGE_CACHE_KEY)

  if (!accountKey || removingAccounts.has(accountKey)) {
    return Promise.resolve()
  }

  const key = `${accountKey}:${slot}`
  const pending = pendingWrites.get(key)

  if (pending) {
    pending.next = image

    return pending.task
  }

  const write: PendingWrite = {
    next: image,
    task: Promise.resolve().then(async () => {
      try {
        while (write.next !== undefined && !removingAccounts.has(accountKey)) {
          const value = write.next
          write.next = undefined

          try {
            if (value) {
              await withImageStore('readwrite', store =>
                store.put({ base64: value.base64, contentType: value.contentType }, key)
              )
            } else {
              await withImageStore('readwrite', store => store.delete(key))
            }

            if (accountKey === accountStorageKey(IMAGE_CACHE_KEY) && !removingAccounts.has(accountKey)) {
              persistString(IMAGE_CACHE_KEY, JSON.stringify({ slot, revision: crypto.randomUUID() }))
            }
          } catch (error) {
            if (accountKey === accountStorageKey(IMAGE_CACHE_KEY)) {
              storageFailure(value ? 'write' : 'remove', error)
            }
          }
        }
      } finally {
        pendingWrites.delete(key)
      }
    })
  }

  pendingWrites.set(key, write)

  return write.task
}

export async function loadCreationDraftImage(slot: string): Promise<CreationDraftImage | null> {
  const accountKey = accountStorageKey(IMAGE_CACHE_KEY)

  if (!accountKey || removingAccounts.has(accountKey)) {
    return null
  }

  const epoch = currentClearEpoch()

  try {
    const key = `${accountKey}:${slot}`
    await pendingWrites.get(key)?.task

    if (epoch !== currentClearEpoch()) {
      return null
    }

    const image: unknown = await withImageStore('readonly', store => store.get(key))

    if (epoch !== currentClearEpoch() || image === undefined) {
      return null
    }

    if (
      !isRecord(image) ||
      typeof image.base64 !== 'string' ||
      !image.base64 ||
      typeof image.contentType !== 'string' ||
      !/^image\/[\w+.-]+$/i.test(image.contentType)
    ) {
      throw new Error('Invalid reference image')
    }

    return {
      ...image,
      base64: image.base64,
      contentType: image.contentType,
      previewUrl: `data:${image.contentType};base64,${image.base64}`
    }
  } catch (error) {
    if (epoch === currentClearEpoch()) {
      storageFailure('read', error)
    }

    return null
  }
}

export function subscribeCreationDraftImage(slot: string, onChange: () => void): () => void {
  const changed = (event: StorageEvent) => {
    if (event.key !== accountStorageKey(IMAGE_CACHE_KEY) || !event.newValue) {
      return
    }

    let notification: unknown

    try {
      notification = JSON.parse(event.newValue)
    } catch (error) {
      storageFailure('read', error)

      return
    }

    if (isRecord(notification) && notification.slot === slot) {
      onChange()
    }
  }

  window.addEventListener('storage', changed)

  return () => window.removeEventListener('storage', changed)
}

registerAccountCacheRemovalHandler(async accountId => {
  const accountKey = accountStorageKey(IMAGE_CACHE_KEY, accountId)

  if (!accountKey) {
    return
  }

  const prefix = `${accountKey}:`
  removingAccounts.add(accountKey)

  try {
    await Promise.all([...pendingWrites].filter(([key]) => key.startsWith(prefix)).map(([, write]) => write.task))
    // “;” 紧邻 “:”，区间只包含该账户的所有槽位，不遍历其他账户的图像。
    await withImageStore('readwrite', store => store.delete(IDBKeyRange.bound(prefix, `${accountKey};`, false, true)))
  } finally {
    removingAccounts.delete(accountKey)
  }
})
