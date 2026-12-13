import { atom } from 'nanostores'

import { isAccountId } from '@client-shared/accounts'

import { log } from './log'

type StorageIssue = 'read' | 'write' | 'remove'
export const $storageIssue = atom<{ operation: StorageIssue } | null>(null)

export function storageFailure(operation: StorageIssue, error?: unknown): void {
  if ($storageIssue.get()?.operation !== operation) {
    log.warn('storage', operation, error instanceof Error ? error.name : 'Invalid data')
  }

  $storageIssue.set({ operation })
}

interface StorageKeyConfig {
  preserveOnLogout?: boolean
}

const registered = new Map<string, StorageKeyConfig>()
const clearHandlers = new Set<() => void | Promise<void>>()
const restoreHandlers = new Set<() => void>()
const removalHandlers = new Set<(accountId: string) => void | Promise<void>>()
const ACCOUNT_CACHE_OWNER_KEY = 'da.auth.accountCacheOwner'
const initialOwner = storedString(ACCOUNT_CACHE_OWNER_KEY)
let storageAccountId = isAccountId(initialOwner) ? initialOwner : null
let switchingAccount = false
let clearEpoch = 0

if (initialOwner !== null && !storageAccountId) {
  storageFailure('read')
}

export function currentStorageAccount() {
  return storageAccountId
}

// 旧窗口的异步回写须同时核对账户和清理代次。
export function currentClearEpoch(): number {
  return clearEpoch
}

export function registerCompanionStorageKey(key: string, config: StorageKeyConfig = {}): string {
  registered.set(key, config)

  return key
}

export function accountStorageKey(key: string, accountId?: string | null): string | null {
  const config = registered.get(key)

  if (!config || config.preserveOnLogout) {
    return key
  }

  const owner = accountId === undefined ? storageAccountId : accountId

  return owner ? `da.accounts.${owner}:${key}` : null
}

export function registerAccountCacheRemovalHandler(handler: (accountId: string) => void | Promise<void>): () => void {
  removalHandlers.add(handler)

  return () => removalHandlers.delete(handler)
}

export function registerStorageClearHandler(handler: () => void | Promise<void>): () => void {
  clearHandlers.add(handler)

  return () => clearHandlers.delete(handler)
}

export function registerStorageRestoreHandler(handler: () => void): () => void {
  restoreHandlers.add(handler)

  return () => restoreHandlers.delete(handler)
}

export function storedString(key: string): null | string {
  const target = accountStorageKey(key)

  try {
    return target ? window.localStorage.getItem(target) : null
  } catch (error) {
    storageFailure('read', error)

    return null
  }
}

export function persistString(key: string, value: null | string): void {
  const target = accountStorageKey(key)

  if (!target || (switchingAccount && registered.has(key))) {
    return
  }

  try {
    if (value === null) {
      window.localStorage.removeItem(target)
    } else {
      window.localStorage.setItem(target, value)
    }
  } catch (error) {
    storageFailure(value === null ? 'remove' : 'write', error)
  }
}

type Validator<T> = (value: unknown) => value is T

function parsedJson(key: string): unknown {
  const raw = storedString(key)

  if (raw === null) {
    return undefined
  }

  try {
    return JSON.parse(raw)
  } catch (error) {
    storageFailure('read', error)

    return undefined
  }
}

export function storedJson<T>(key: string, fallback: T, validate: Validator<T>): T {
  const value = parsedJson(key)

  if (value === undefined) {
    return fallback
  }

  if (validate(value)) {
    return value
  }

  storageFailure('read')

  return fallback
}

interface PersistedOptions<T> extends StorageKeyConfig {
  key: string
  fallback: T
}

function persisted<T>(
  { key, fallback, preserveOnLogout }: PersistedOptions<T>,
  load: () => T,
  serialize: (value: T) => string | undefined
) {
  registerCompanionStorageKey(key, { preserveOnLogout })
  const $atom = atom<T>(load())
  const reload = () => $atom.set(load())

  if (!preserveOnLogout) {
    registerStorageClearHandler(() => $atom.set(fallback))
    registerStorageRestoreHandler(reload)
  }

  return {
    $atom,
    get: () => $atom.get(),
    reload,
    reset() {
      $atom.set(fallback)
      persistString(key, null)
    },
    set(value: T) {
      $atom.set(value)

      try {
        const text = serialize(value)

        if (text !== undefined) {
          persistString(key, text)
        }
      } catch (error) {
        storageFailure('write', error)
      }
    }
  }
}

export function definePersistedAtom<T extends object>(
  options: PersistedOptions<T> & ({ isPersistable: Validator<T> } | { normalize: (value: unknown) => T })
) {
  const { key, fallback } = options

  if ('normalize' in options) {
    return persisted(
      options,
      () => options.normalize(parsedJson(key) ?? fallback),
      value => JSON.stringify(value)
    )
  }

  const { isPersistable } = options

  // 允许界面保留不完整的过渡状态，完整快照才能覆盖持久缓存。
  return persisted(
    options,
    () => storedJson(key, fallback, isPersistable),
    value => (isPersistable(value) ? JSON.stringify(value) : undefined)
  )
}

export function definePersistedBoolean(options: PersistedOptions<boolean>) {
  return persisted(
    options,
    () => {
      const raw = storedString(options.key)

      if (raw === 'true' || raw === 'false') {
        return raw === 'true'
      }

      if (raw !== null) {
        storageFailure('read')
      }

      return options.fallback
    },
    String
  )
}

export function definePersistedEnum<T extends string>(options: PersistedOptions<T> & { allowed: readonly T[] }) {
  return persisted(
    options,
    () => {
      const raw = storedString(options.key)

      if (raw === null) {
        return options.fallback
      }

      const value = options.allowed.find(item => item === raw)

      if (value === undefined) {
        storageFailure('read')
      }

      return value ?? options.fallback
    },
    value => value
  )
}

async function removeAccountCaches(accountId: string) {
  const prefix = `da.accounts.${accountId}:`

  try {
    for (const key of Object.keys(window.localStorage)) {
      if (key.startsWith(prefix)) {
        persistString(key, null)
      }
    }
  } catch (error) {
    storageFailure('remove', error)
  }

  const results = await Promise.allSettled(Array.from(removalHandlers, async handler => handler(accountId)))

  for (const result of results) {
    if (result.status === 'rejected') {
      storageFailure('remove', result.reason)
    }
  }
}

export async function setStorageAccount(accountId: string | null, removedAccountId?: string): Promise<void> {
  if (storageAccountId === accountId && removedAccountId !== accountId) {
    if (removedAccountId) {
      await removeAccountCaches(removedAccountId)
    }

    return
  }

  // 重置内存时禁止监听器把默认值写回旧账户。
  clearEpoch++
  switchingAccount = true

  try {
    const results = await Promise.allSettled(Array.from(clearHandlers, async handler => handler()))

    for (const result of results) {
      if (result.status === 'rejected') {
        storageFailure('remove', result.reason)
      }
    }

    if (removedAccountId) {
      await removeAccountCaches(removedAccountId)
    }

    storageAccountId = accountId
    persistString(ACCOUNT_CACHE_OWNER_KEY, accountId)

    for (const restore of restoreHandlers) {
      try {
        restore()
      } catch (error) {
        storageFailure('read', error)
      }
    }
  } finally {
    switchingAccount = false
  }
}
