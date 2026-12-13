import { captureAuthScope } from '@/shared/lib/authed-api'
import { log } from '@/shared/lib/log'
import { accountStorageKey, registerCompanionStorageKey } from '@/shared/lib/storage'
import { notify } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'

import { isRecord } from '../../../../shared/is-record'

// 多窗口共用请求编号。锁只包住本机读改写，网络调用不占锁。
function editRequests(key: string, current: () => boolean, draft: string, confirmed?: string) {
  return navigator.locks.request(key, { signal: AbortSignal.timeout(5000) }, () => {
    if (!current()) {
      throw new Error('Session changed')
    }

    const text = localStorage.getItem(key)
    const saved: unknown = text === null ? { ids: {} } : JSON.parse(text)

    if (!isRecord(saved) || !isRecord(saved.ids)) {
      throw new Error('Invalid request list')
    }

    const ids = saved.ids
    const id = ids[draft]

    if (confirmed !== undefined) {
      if (id === confirmed) {
        delete ids[draft]

        if (Object.keys(ids).length) {
          localStorage.setItem(key, JSON.stringify({ ids }))
        } else {
          localStorage.removeItem(key)
        }
      }

      return confirmed
    }

    if (id !== undefined) {
      if (typeof id !== 'string' || !id.trim() || id.length > 128) {
        throw new Error('Invalid saved request id')
      }

      return id
    }

    const next = crypto.randomUUID()
    ids[draft] = next
    localStorage.setItem(key, JSON.stringify({ ids }))

    return next
  })
}

export function creationSubmitter<T>(storageKey: string) {
  registerCompanionStorageKey(storageKey)
  const pending = new Map<string, { current: () => boolean; promise: Promise<T> }>()

  return async (draft: Record<string, unknown>, submit: (requestId: string) => Promise<T>): Promise<T> => {
    const current = captureAuthScope()
    const key = accountStorageKey(storageKey)

    if (!current || !key) {
      throw new Error(getStrings().notifications.errors.requestNotSaved)
    }

    const identity = JSON.stringify(draft)
    const previous = pending.get(identity)

    if (previous?.current()) {
      return previous.promise
    }

    const promise = (async () => {
      let id: string

      try {
        id = await editRequests(key, current, identity)
      } catch (error) {
        log.warn('creation', 'Request id not saved', error instanceof Error ? error.name : 'storage')
        throw new Error(getStrings().notifications.errors.requestNotSaved)
      }

      if (!current()) {
        throw new Error('Session changed')
      }

      const result = await submit(id)

      if (current()) {
        try {
          await editRequests(key, current, identity, id)
        } catch (error) {
          if (current()) {
            log.warn('creation', 'Request id not cleared', error instanceof Error ? error.name : 'storage')
            notify({ kind: 'warning', message: getStrings().notifications.errors.requestNotCleared })
          }
        }
      }

      return result
    })()

    pending.set(identity, { current, promise })

    try {
      return await promise
    } finally {
      if (pending.get(identity)?.promise === promise) {
        pending.delete(identity)
      }
    }
  }
}
