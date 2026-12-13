import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'

import type { DesktopAccount, DesktopAuthSnapshot } from '@ipc/contracts'

import type { ApiResponse, HttpFetch } from '../../../shared/api'
import { ApiError } from '../../../shared/errors'
import { isRecord } from '../../../shared/is-record'
import { isResourceId } from '../../../shared/resource-id'
import type { SafeStorageApi } from '../security/hardening'
import type { BackendAuth, BackendClientContext, BackendSessionPort } from '../shared/backend-port'
import { normalizeBaseUrl } from '../shared/config'
import { atomicWriteFile, createSerialQueue, preserveDamagedFile, readLocalJson } from '../shared/utils'

import { createBackendClient, isRetryableBackendError } from './client'

const REFRESH_LEAD_MS = 5 * 60 * 1000
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1

class SessionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = 'SessionError'
  }
}

type SessionUser = { id: string; username: string }
type RefreshPayload = NonNullable<Parameters<BackendSessionPort['refresh']>[0]>
type EncryptedCode = { encoding: 'safeStorage'; value: string }
type StoredAccount = { activationCode: EncryptedCode; baseUrl: string; user: SessionUser }
type ActiveSession = BackendAuth & { tokenExpiresAt: number; user: SessionUser; codeHash: string }

export interface BackendSessionOptions {
  fetchImpl: HttpFetch
  log?: (chunk: string) => void
  now?: () => number
  onExpired?: (previous: DesktopAuthSnapshot) => void
  safeStorage?: null | SafeStorageApi
  userDataDir: string
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function accountId(baseUrl: string, userId: string): string {
  return digest(`${baseUrl}\0${userId}`)
}

function validUser(value: unknown): value is SessionUser {
  return isRecord(value) && isResourceId(value.id) && typeof value.username === 'string' && !!value.username.trim()
}

function decodeBaseUrl(code: string): string {
  // 解码异常可能包含原始凭据，不能作为日志或 cause 转发。
  try {
    if (code.length <= 2048 && /^[A-Za-z0-9_-]+={0,2}$/.test(code)) {
      const data: unknown = JSON.parse(Buffer.from(code, 'base64url').toString('utf8'))

      if (
        isRecord(data) &&
        typeof data.b === 'string' &&
        typeof data.t === 'string' &&
        /^[A-Za-z0-9_-]{43}$/.test(data.t)
      ) {
        return normalizeBaseUrl(data.b)
      }
    }
  } catch {
    throw new SessionError('invalid-code', '激活码格式无效。')
  }

  throw new SessionError('invalid-code', '激活码格式无效。')
}

function checkedAccount(item: unknown): StoredAccount {
  if (isRecord(item) && validUser(item.user) && typeof item.baseUrl === 'string' && isRecord(item.activationCode)) {
    const { encoding, value } = item.activationCode

    if (encoding === 'safeStorage' && typeof value === 'string' && value) {
      return {
        baseUrl: normalizeBaseUrl(item.baseUrl),
        user: { id: item.user.id, username: item.user.username },
        activationCode: { encoding, value }
      }
    }
  }

  throw new SessionError('invalid-account', '本机账户记录损坏。')
}

function sessionError(error: unknown): never {
  if (!(error instanceof ApiError)) {
    throw error
  }

  if (error.isLoginExpired) {
    throw new SessionError('bad-credentials', '登录凭据已失效，请重新激活。', 401)
  }

  throw new SessionError(error.code, error.message, error.status ?? undefined, { cause: error })
}

function snapshotOf({ accountId, sessionId, tokenExpiresAt }: ActiveSession): DesktopAuthSnapshot {
  return { accountId, sessionId, tokenExpiresAt }
}

export function createBackendSession(options: BackendSessionOptions): BackendSessionPort {
  const { fetchImpl, now = Date.now, safeStorage, userDataDir, log = () => {} } = options

  if (!userDataDir || typeof fetchImpl !== 'function') {
    throw new SessionError('invalid-session-options', 'userDataDir and fetchImpl are required')
  }

  const sessionPath = path.join(userDataDir, 'agent-session.json')
  const enqueue = createSerialQueue()
  const backendAt = (baseUrl: string) => createBackendClient({ baseUrl, fetch: fetchImpl })
  let accounts = new Map<string, StoredAccount>()
  const unreadable: unknown[] = []
  let loaded = false
  let damaged = false
  let selected: string | null = null
  let cached: ActiveSession | null = null
  let timer: NodeJS.Timeout | undefined
  let pendingRefresh: { context: string; promise: Promise<DesktopAuthSnapshot> } | null = null

  // 只索引账户元数据。密文在切换到对应账户时才交给钥匙串。
  function loadAccounts(): void {
    if (loaded) {
      return
    }

    let record: unknown

    try {
      record = readLocalJson(sessionPath)
    } catch (error) {
      throw new SessionError('session-read-failed', '无法读取本机账户，请检查文件访问权限。', undefined, {
        cause: error
      })
    }

    loaded = true

    if (record === undefined) {
      return
    }

    if (!isRecord(record) || !Array.isArray(record.accounts)) {
      damaged = true
      log('[session] Invalid account file, preserving original before next save')

      return
    }

    for (const entry of record.accounts) {
      try {
        const saved = checkedAccount(entry)
        const id = accountId(saved.baseUrl, saved.user.id)

        if (!accounts.has(id)) {
          accounts.set(id, saved)
        }
      } catch {
        unreadable.push(entry)
        log('[session] Malformed saved account preserved')
      }
    }

    const active = record.activeAccountId

    if (typeof active === 'string' && accounts.has(active)) {
      selected = active
    } else if (active != null) {
      damaged = true
      log('[session] Selected account is missing')
    }
  }

  async function preserveOriginal() {
    if (damaged) {
      await preserveDamagedFile(sessionPath)
      damaged = false
    }
  }

  async function persist(next: Map<string, StoredAccount>, activeAccountId: string | null) {
    await preserveOriginal()
    await atomicWriteFile(sessionPath, JSON.stringify({ accounts: [...next.values(), ...unreadable], activeAccountId }))
    accounts = next
    selected = activeAccountId
  }

  function clearActive() {
    clearTimeout(timer)
    pendingRefresh = null
    cached = null
  }

  function expire(current: ActiveSession) {
    if (current === cached) {
      clearActive()
      options.onExpired?.(snapshotOf(current))
    }
  }

  function active() {
    if (cached && now() >= cached.tokenExpiresAt) {
      expire(cached)
    }

    return cached
  }

  function getSession() {
    const current = active()

    return current ? snapshotOf(current) : null
  }

  function listAccounts(): DesktopAccount[] {
    try {
      loadAccounts()
    } catch {
      log('[session] Account index unavailable')

      return []
    }

    const owner = active()?.accountId

    return Array.from(accounts, ([id, { user, baseUrl }]) => ({
      active: id === owner,
      id,
      baseUrl,
      username: user.username
    }))
  }

  function validate(response: ApiResponse<'user.activate'>, expectedId?: string) {
    const token = response?.access_token
    const user = response?.user
    const seconds = response?.expires_in
    const tokenExpiresAt = now() + seconds * 1000

    if (
      typeof token !== 'string' ||
      !token ||
      /\s/.test(token) ||
      !validUser(user) ||
      !Number.isSafeInteger(seconds) ||
      seconds <= 0 ||
      !Number.isSafeInteger(tokenExpiresAt)
    ) {
      throw new SessionError('invalid-session-response', '服务器返回的登录信息不完整。')
    }

    if (expectedId && user.id !== expectedId) {
      throw new SessionError('wrong-account', '返回的账户身份不一致，未切换账户。')
    }

    return { token, tokenExpiresAt, user: { id: user.id, username: user.username } }
  }

  function scheduleRefresh(current: ActiveSession, retryAt?: number, payload: RefreshPayload = {}) {
    clearTimeout(timer)
    const time = now()
    const ttl = current.tokenExpiresAt - time

    const due = Math.min(
      current.tokenExpiresAt,
      retryAt ?? current.tokenExpiresAt - (ttl > REFRESH_LEAD_MS ? REFRESH_LEAD_MS : ttl / 2)
    )

    timer = setTimeout(
      () => {
        if (active() !== current) {
          return
        }

        if (now() < due) {
          scheduleRefresh(current, due, payload)
        } else {
          void refresh(payload).catch(() => log('[session] Proactive refresh failed'))
        }
      },
      Math.min(Math.max(1, Math.ceil(due - time)), MAX_TIMER_DELAY_MS)
    )
    timer.unref()
  }

  function logoutBackend(session: ActiveSession) {
    return backendAt(session.baseUrl).invoke(
      'user.logout',
      {},
      { headers: { Authorization: `Bearer ${session.token}` } }
    )
  }

  function retire(session: ActiveSession) {
    void logoutBackend(session).catch(() => log('[session] Could not sign out retired session'))
  }

  function encrypt(code: string): EncryptedCode {
    if (!safeStorage?.isEncryptionAvailable()) {
      throw new SessionError('safe-storage-unavailable', '安全存储不可用，请启用系统钥匙串后重试。')
    }

    return { encoding: 'safeStorage', value: safeStorage.encryptString(code).toString('base64') }
  }

  async function activateCode(
    code: string,
    clientContext?: BackendClientContext,
    saved?: StoredAccount
  ): Promise<DesktopAuthSnapshot> {
    const baseUrl = decodeBaseUrl(code)

    if (saved && saved.baseUrl !== baseUrl) {
      throw new SessionError('wrong-server', '已保存的账户与激活码服务器不一致。')
    }

    const codeHash = digest(code)
    const previous = active()

    if (previous?.codeHash === codeHash && (!saved || saved.user.id === previous.user.id)) {
      return snapshotOf(previous)
    }

    // 远端激活会替换旧会话，先确认本机可安全保存。
    const activationCode = saved?.activationCode ?? encrypt(code)
    await preserveOriginal()

    const response = await backendAt(baseUrl)
      .invoke('user.activate', { body: { client_context: clientContext ?? undefined, code } })
      .catch(sessionError)

    const verified = validate(response, saved?.user.id)
    const id = accountId(baseUrl, verified.user.id)
    const next = { ...verified, accountId: id, baseUrl, sessionId: randomUUID(), codeHash }

    if (!saved || selected !== id || verified.user.username !== saved.user.username) {
      try {
        await persist(new Map(accounts).set(id, { baseUrl, user: verified.user, activationCode }), id)
      } catch (error) {
        retire(next)

        if (cached?.accountId === id) {
          expire(cached)
        }

        throw new SessionError('session-write-failed', '无法保存账户，请检查本机可用空间和写入权限。', undefined, {
          cause: error
        })
      }
    }

    if (cached && cached.accountId !== id) {
      retire(cached)
    }

    clearActive()
    cached = next
    scheduleRefresh(next)
    log('[session] Account activated')

    return snapshotOf(next)
  }

  function activate({ code, clientContext }: { code?: string; clientContext?: BackendClientContext } = {}) {
    return enqueue(() => {
      if (typeof code !== 'string' || !code.trim()) {
        throw new SessionError('missing-code', '请输入激活码。')
      }

      loadAccounts()

      return activateCode(code.trim(), clientContext)
    })
  }

  function activateSaved(id: string, clientContext?: BackendClientContext) {
    const saved = accounts.get(id)

    if (!saved) {
      throw new SessionError('account-not-found', '该账户未保存在本机。')
    }

    let code: string

    try {
      if (!safeStorage?.isEncryptionAvailable() || !safeStorage.decryptString) {
        throw new Error()
      }

      code = safeStorage.decryptString(Buffer.from(saved.activationCode.value, 'base64'))
    } catch {
      throw new SessionError('safe-storage-unavailable', '无法解密账户，请检查钥匙串或重新激活。')
    }

    return activateCode(code, clientContext, saved)
  }

  function restoreSession() {
    return enqueue(async () => {
      loadAccounts()

      if (damaged) {
        throw new SessionError('invalid-session-file', '本机账户文件损坏，原文件将保留。')
      }

      return selected ? activateSaved(selected) : null
    })
  }

  function switchAccount(id: string, { clientContext }: { clientContext?: BackendClientContext } = {}) {
    return enqueue(() => {
      loadAccounts()

      return activateSaved(id, clientContext)
    })
  }

  function refresh(payload: RefreshPayload = {}): Promise<DesktopAuthSnapshot> {
    const current = active()

    if (!current) {
      return Promise.reject(new SessionError('not-logged-in', '请先登录。'))
    }

    const context = JSON.stringify(payload.clientContext ?? null)

    if (pendingRefresh) {
      if (!payload.clientContext || context === pendingRefresh.context) {
        return pendingRefresh.promise
      }

      return pendingRefresh.promise.then(() => {
        if (cached?.sessionId !== current.sessionId) {
          throw new SessionError('session-superseded', '账户会话已切换。')
        }

        return refresh(payload)
      })
    }

    const promise = refreshCurrent(current, payload).finally(() => {
      if (pendingRefresh?.promise === promise) {
        pendingRefresh = null
      }
    })

    pendingRefresh = { context, promise }

    return promise
  }

  async function refreshCurrent(current: ActiveSession, payload: RefreshPayload) {
    try {
      const response = await backendAt(current.baseUrl).invoke(
        'user.refresh_session',
        { body: { client_context: payload.clientContext ?? undefined } },
        { headers: { Authorization: `Bearer ${current.token}` } }
      )

      if (cached !== current) {
        throw new SessionError('session-superseded', '账户会话已切换。')
      }

      cached = { ...current, ...validate(response, current.user.id) }
      scheduleRefresh(cached)

      return snapshotOf(cached)
    } catch (error) {
      if (cached === current) {
        if (now() >= current.tokenExpiresAt || (error instanceof ApiError && error.isLoginExpired)) {
          expire(current)
        } else if (isRetryableBackendError(error) || (error instanceof ApiError && error.status === 429)) {
          const after = error instanceof ApiError ? error.retryAfterMs : undefined
          scheduleRefresh(current, now() + Math.max(1000, after ?? 5000), payload)
        } else {
          scheduleRefresh(current, current.tokenExpiresAt)
        }
      }

      return sessionError(error)
    }
  }

  function logout(sessionId: string) {
    return enqueue(async () => {
      const previous = cached

      if (!previous || previous.sessionId !== sessionId) {
        return { ignored: true, ok: true }
      }

      clearActive()

      try {
        await logoutBackend(previous)

        return { ok: true }
      } catch {
        log('[session] Backend logout could not be confirmed')

        return { backendUnreachable: true, error: '未能确认服务器已退出登录。', ok: true }
      }
    })
  }

  function removeAccount(id: string) {
    return enqueue(async () => {
      loadAccounts()
      const next = new Map(accounts)

      if (!next.delete(id)) {
        return
      }

      await persist(next, selected === id ? null : selected)

      if (cached?.accountId === id) {
        retire(cached)
        clearActive()
      }
    })
  }

  return {
    activate,
    getSession,
    getSelectedAccount: () => {
      loadAccounts()
      const saved = selected && accounts.get(selected)

      return selected && saved ? { id: selected, baseUrl: saved.baseUrl } : null
    },
    getCurrentAuth: () => {
      const current = active()

      if (!current) {
        return null
      }

      const { accountId, baseUrl, sessionId, token } = current

      return { accountId, baseUrl, sessionId, token }
    },
    listAccounts,
    logout,
    refresh,
    removeAccount,
    restoreSession,
    switchAccount
  }
}
