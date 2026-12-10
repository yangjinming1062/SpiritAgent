import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'

import { errorMessage } from '@runtime'

import type { ApiResponse, HttpFetch } from '../../../shared/api'
import { ApiError } from '../../../shared/errors'
import { isResourceId } from '../../../shared/resource-id'
import type { SafeStorageApi } from '../security/hardening'
import type {
  BackendClientContext,
  BackendClientPort,
  BackendSessionPort,
  SessionSnapshotPort
} from '../shared/backend-port'
import { atomicWriteFile, createSerialQueue, safeReadJson } from '../shared/utils'

import { createBackendClient, isRetryableBackendError, normalizeBaseUrl } from './client'

const SESSION_FILENAME = 'agent-session.json'
const REFRESH_LEAD_MS = 5 * 60 * 1000
const REFRESH_RETRY_FALLBACK_MS = 5000
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1

interface SessionErrorOptions {
  cause?: unknown
  code: string
  message: string
  status?: number
}

class SessionError extends Error {
  code: string
  status?: number

  constructor({ cause, code, message, status }: SessionErrorOptions) {
    super(message)
    this.name = 'SessionError'
    this.code = code

    if (cause) {
      this.cause = cause
    }

    if (status !== undefined) {
      this.status = status
    }
  }
}

interface SessionUser {
  id: string
  username: string
}

interface EncryptedToken {
  encoding: 'safeStorage'
  value: string
}

interface SavedAccount {
  activationCode: string
  baseUrl: string
  id: string
  user: SessionUser
}

interface StoredAccount {
  activationCode: EncryptedToken
  baseUrl: string
  user: SessionUser
}

interface StoredAccountsPayload {
  // 含读取失败、原样保留的条目。
  accounts: unknown[]
  activeAccountId: null | string
}

type TokenAuthResponse = ApiResponse<'user.activate'>
type RefreshPayload = NonNullable<Parameters<BackendSessionPort['refresh']>[0]>

interface ActiveSession extends SavedAccount {
  sessionId: string
  token: string
  tokenExpiresAt: number
}

export interface AccountSummary {
  active: boolean
  baseUrl: string
  id: string
  username: string
}

export interface BackendSessionOptions {
  fetchImpl: HttpFetch
  log?: (chunk: string) => void
  now?: () => number
  onExpired?: (previous: SessionSnapshotPort) => void
  safeStorage?: null | SafeStorageApi
  userDataDir: string
}

function encryptToken(raw: string, safeStorage?: null | SafeStorageApi): EncryptedToken {
  if (!safeStorage?.isEncryptionAvailable?.()) {
    throw new SessionError({
      code: 'safe-storage-unavailable',
      message: '安全存储不可用，无法保存激活码。请启用系统钥匙串后重试。'
    })
  }

  return { encoding: 'safeStorage', value: safeStorage.encryptString(raw).toString('base64') }
}

function decryptToken(blob: unknown, safeStorage?: null | SafeStorageApi): string {
  const value = (blob && typeof blob === 'object' ? blob : {}) as { encoding?: unknown; value?: unknown }

  if (value.encoding !== 'safeStorage' || typeof value.value !== 'string') {
    throw new Error('activation code is not a safeStorage blob')
  }

  if (!safeStorage?.isEncryptionAvailable?.() || !safeStorage.decryptString) {
    throw new Error('safe storage is unavailable')
  }

  const code = safeStorage.decryptString(Buffer.from(value.value, 'base64'))

  if (!code) {
    throw new Error('decrypted activation code is empty')
  }

  return code
}

function normalizeUser(raw: unknown): null | SessionUser {
  if (!raw || typeof raw !== 'object') {
    return null
  }

  const user = raw as { id?: unknown; username?: unknown }

  if (!isResourceId(user.id) || typeof user.username !== 'string' || !user.username) {
    return null
  }

  return { id: user.id, username: user.username }
}

function accountId(baseUrl: string, userId: string): string {
  return createHash('sha256').update(`${baseUrl}\0${userId}`).digest('hex')
}

function decodeActivationCode(code: string): string {
  const raw = Buffer.from(code, 'base64url').toString('utf8')
  let data: { b?: unknown; t?: unknown }

  try {
    data = JSON.parse(raw) as { b?: unknown; t?: unknown }
  } catch {
    // JSON.parse 的错误文案会引用输入片段，激活码含令牌，原始错误不能进入日志或 cause。
    throw new Error('activation code is not valid JSON')
  }

  if (typeof data.b !== 'string' || !data.b || typeof data.t !== 'string' || !data.t) {
    throw new Error('activation code missing required fields')
  }

  return normalizeBaseUrl(data.b)
}

function readStoredAccount(item: unknown, safeStorage?: null | SafeStorageApi): SavedAccount {
  if (!item || typeof item !== 'object') {
    throw new Error('malformed entry')
  }

  const stored = item as { activationCode?: unknown; baseUrl?: unknown; user?: unknown }

  if (typeof stored.baseUrl !== 'string') {
    throw new Error('missing base URL')
  }

  const user = normalizeUser(stored.user)

  if (!user) {
    throw new Error('invalid user')
  }

  const code = decryptToken(stored.activationCode, safeStorage)
  const baseUrl = decodeActivationCode(code)

  if (baseUrl !== normalizeBaseUrl(stored.baseUrl)) {
    throw new Error('base URL does not match the activation code')
  }

  return { activationCode: code, baseUrl, id: accountId(baseUrl, user.id), user }
}

export function createBackendSession(options: BackendSessionOptions): BackendSessionPort {
  const { fetchImpl, now = () => Date.now(), safeStorage = null, userDataDir } = options

  if (!userDataDir || typeof fetchImpl !== 'function') {
    throw new SessionError({ code: 'invalid-session-options', message: 'userDataDir and fetchImpl are required' })
  }

  const sessionPath = path.join(userDataDir, SESSION_FILENAME)
  const log = options.log ?? (() => {})
  let loaded = false
  let accounts: SavedAccount[] = []
  // 读取失败的条目原样写回：安全存储暂不可用等情况下，下次保存不能把账户永久删掉。
  const unreadableAccounts: unknown[] = []
  let activeAccountId: null | string = null
  let cached: null | ActiveSession = null
  let refreshTimer: NodeJS.Timeout | null = null
  let pendingRefresh: Promise<null | SessionSnapshotPort> | null = null
  let sessionEpoch = 0
  const enqueue = createSerialQueue()
  const backendAt = (baseUrl: string): BackendClientPort => createBackendClient({ baseUrl, fetch: fetchImpl })

  const logoutBackend = (account: ActiveSession): Promise<unknown> =>
    backendAt(account.baseUrl).invoke('user.logout', {}, { headers: { Authorization: `Bearer ${account.token}` } })

  function loadAccounts(): void {
    if (loaded) {
      return
    }

    loaded = true
    const record = safeReadJson<Partial<StoredAccountsPayload>>(sessionPath)

    if (!Array.isArray(record?.accounts)) {
      return
    }

    record.accounts.forEach((item, index) => {
      let account: SavedAccount

      try {
        account = readStoredAccount(item, safeStorage)
      } catch (error) {
        log(`[session] stored account #${index} not loaded: ${errorMessage(error)}`)
        unreadableAccounts.push(item)

        return
      }

      if (!accounts.some(existing => existing.id === account.id)) {
        accounts.push(account)
      }
    })

    activeAccountId = typeof record.activeAccountId === 'string' ? record.activeAccountId : null
  }

  async function persist(nextAccounts: SavedAccount[], nextActiveAccountId: null | string): Promise<void> {
    const stored: StoredAccount[] = nextAccounts.map(account => ({
      activationCode: encryptToken(account.activationCode, safeStorage),
      baseUrl: account.baseUrl,
      user: account.user
    }))

    const payload: StoredAccountsPayload = {
      accounts: [...stored, ...unreadableAccounts],
      activeAccountId: nextActiveAccountId
    }

    await atomicWriteFile(sessionPath, JSON.stringify(payload, null, 2))
  }

  function clearRefreshTimer(): void {
    if (refreshTimer) {
      clearTimeout(refreshTimer)
    }

    refreshTimer = null
  }

  function clearActive(): void {
    sessionEpoch++
    clearRefreshTimer()
    pendingRefresh = null
    cached = null
  }

  function snapshot(): null | SessionSnapshotPort {
    if (!cached) {
      return null
    }

    return {
      accountId: cached.id,
      baseUrl: cached.baseUrl,
      hasToken: true,
      sessionId: cached.sessionId,
      tokenExpiresAt: cached.tokenExpiresAt,
      user: cached.user
    }
  }

  function listAccounts(): AccountSummary[] {
    loadAccounts()

    return accounts.map(account => ({
      active: Boolean(cached?.token && cached.id === account.id),
      baseUrl: account.baseUrl,
      id: account.id,
      username: account.user.username
    }))
  }

  function translateBackendError(error: unknown): never {
    if (!(error instanceof ApiError)) {
      throw error
    }

    if (error.isLoginExpired) {
      throw new SessionError({ cause: error, code: 'bad-credentials', message: '激活码无效。', status: 401 })
    }

    throw new SessionError({
      cause: error,
      code: error.code || 'backend-error',
      message: error.message,
      status: error.status ?? undefined
    })
  }

  function validateResponse(
    response: TokenAuthResponse,
    fallbackCode: string
  ): { expiresAt: number; token: string; user: SessionUser } {
    const user = normalizeUser(response?.user)

    if (!response || typeof response.access_token !== 'string' || !response.access_token || !user) {
      throw new SessionError({ code: fallbackCode, message: 'Backend did not return a valid session.' })
    }

    if (!Number.isFinite(response.expires_in) || response.expires_in <= 0) {
      throw new SessionError({ code: fallbackCode, message: 'Backend did not return a valid token expiry.' })
    }

    return { expiresAt: now() + response.expires_in * 1000, token: response.access_token, user }
  }

  function scheduleRefresh(refreshAt?: number, payload: RefreshPayload = {}): void {
    clearRefreshTimer()

    const current = cached
    const time = now()

    if (!current) {
      return
    }

    const ttl = current.tokenExpiresAt - time

    const due = Math.min(
      current.tokenExpiresAt,
      refreshAt ?? current.tokenExpiresAt - (ttl > REFRESH_LEAD_MS ? REFRESH_LEAD_MS : ttl / 2)
    )

    refreshTimer = setTimeout(
      () => {
        refreshTimer = null

        if (cached !== current) {
          return
        }

        if (now() >= current.tokenExpiresAt) {
          void expireCurrent(current).catch(error =>
            log(`[session] expiring the session failed: ${errorMessage(error)}`)
          )
        } else if (now() < due) {
          scheduleRefresh(due, payload)
        } else {
          void refresh(payload).catch(error => log(`[session] proactive refresh failed: ${errorMessage(error)}`))
        }
      },
      Math.min(Math.max(1, Math.ceil(due - time)), MAX_TIMER_DELAY_MS)
    )
    refreshTimer.unref?.()
  }

  function expireCurrent(current: ActiveSession): Promise<void> {
    return enqueue(() => {
      if (cached !== current) {
        return
      }

      const previous = snapshot()
      clearActive()

      if (previous) {
        options.onExpired?.(previous)
      }
    })
  }

  function retirePrevious(previous: null | ActiveSession, next: ActiveSession): void {
    if (!previous || previous.id === next.id) {
      return
    }

    void logoutBackend(previous).catch(error => {
      log(`[session] previous account logout failed: ${errorMessage(error)}`)
    })
  }

  async function activateCode(code: string, clientContext?: BackendClientContext): Promise<null | SessionSnapshotPort> {
    loadAccounts()

    if (cached?.activationCode === code && cached.tokenExpiresAt > now()) {
      return snapshot()
    }

    // 预检：安全存储不可用时先失败，避免网络激活成功后无法保存凭据。
    encryptToken(code, safeStorage)

    let baseUrl: string

    try {
      baseUrl = decodeActivationCode(code)
    } catch (error) {
      throw new SessionError({ cause: error, code: 'invalid-code', message: '激活码格式无效。' })
    }

    let response: TokenAuthResponse

    try {
      response = await backendAt(baseUrl).invoke('user.activate', {
        body: { client_context: clientContext || undefined, code }
      })
    } catch (error) {
      return translateBackendError(error)
    }

    const verified = validateResponse(response, 'invalid-activate-response')
    const id = accountId(baseUrl, verified.user.id)
    const account: SavedAccount = { activationCode: code, baseUrl, id, user: verified.user }
    const nextAccounts = [...accounts.filter(item => item.id !== id), account]
    await persist(nextAccounts, id)

    const previous = cached
    clearActive()
    accounts = nextAccounts
    activeAccountId = id
    cached = { ...account, sessionId: randomUUID(), token: verified.token, tokenExpiresAt: verified.expiresAt }
    scheduleRefresh()
    retirePrevious(previous, cached)
    log(`[session] activate ok base=${baseUrl} user=${verified.user.username}`)

    return snapshot()
  }

  function activate({
    clientContext,
    code
  }: { clientContext?: BackendClientContext; code?: string } = {}): Promise<null | SessionSnapshotPort> {
    if (!code) {
      return Promise.reject(new SessionError({ code: 'missing-code', message: 'Activation code is required.' }))
    }

    return enqueue(() => activateCode(code, clientContext))
  }

  function switchAccount(
    id: string,
    payload: { clientContext?: BackendClientContext } = {}
  ): Promise<null | SessionSnapshotPort> {
    return enqueue(async () => {
      loadAccounts()
      const account = accounts.find(item => item.id === id)

      if (!account) {
        throw new SessionError({ code: 'account-not-found', message: '该账户未保存在本机。' })
      }

      return activateCode(account.activationCode, payload.clientContext)
    })
  }

  function refresh(payload: RefreshPayload = {}): Promise<null | SessionSnapshotPort> {
    const requested = cached

    if (!requested) {
      return Promise.reject(
        new SessionError({ code: 'not-logged-in', message: 'Cannot refresh without an active session.' })
      )
    }

    if (pendingRefresh) {
      if (!payload.clientContext) {
        return pendingRefresh
      }

      // 带新上下文的手动续签需要前一次轮换后的 JWT。
      return pendingRefresh.then(() => {
        if (cached?.sessionId !== requested.sessionId) {
          throw new SessionError({ code: 'session-superseded', message: 'Session changed during refresh.' })
        }

        return refresh(payload)
      })
    }

    const result = refreshCurrent(requested, payload).finally(() => {
      if (pendingRefresh === result) {
        pendingRefresh = null
      }
    })

    pendingRefresh = result

    return result
  }

  async function refreshCurrent(current: ActiveSession, payload: RefreshPayload): Promise<null | SessionSnapshotPort> {
    const epoch = sessionEpoch

    try {
      const response = await backendAt(current.baseUrl).invoke(
        'user.refresh_session',
        {
          body: { client_context: payload.clientContext || undefined }
        },
        { headers: { Authorization: `Bearer ${current.token}` } }
      )

      if (epoch !== sessionEpoch || cached?.id !== current.id) {
        throw new SessionError({ code: 'session-superseded', message: 'Session changed during refresh.' })
      }

      const verified = validateResponse(response, 'invalid-refresh-response')

      if (verified.user.id !== current.user.id) {
        throw new SessionError({
          code: 'invalid-refresh-response',
          message: 'Backend returned another user during refresh.'
        })
      }

      cached = { ...current, token: verified.token, tokenExpiresAt: verified.expiresAt }
      sessionEpoch++
      scheduleRefresh()

      return snapshot()
    } catch (error) {
      if (epoch === sessionEpoch) {
        if (now() >= current.tokenExpiresAt || (error instanceof ApiError && error.isLoginExpired)) {
          await expireCurrent(current)
        } else if (isRetryableBackendError(error) || (error instanceof ApiError && error.status === 429)) {
          const retryAfter = error instanceof ApiError ? error.retryAfterMs : undefined
          scheduleRefresh(now() + Math.max(1000, retryAfter ?? REFRESH_RETRY_FALLBACK_MS), payload)
        } else {
          scheduleRefresh(current.tokenExpiresAt)
        }
      }

      return translateBackendError(error)
    }
  }

  function logout(
    sessionId: string
  ): Promise<{ backendUnreachable?: boolean; error?: string; ignored?: boolean; ok: boolean }> {
    return enqueue(async () => {
      if (cached?.sessionId !== sessionId) {
        return { ignored: true, ok: true }
      }

      const previous = cached
      clearActive()

      if (!previous) {
        return { ok: true }
      }

      try {
        await logoutBackend(previous)

        return { ok: true }
      } catch (error) {
        const message = errorMessage(error)
        log(`[session] logout backend call failed: ${message}`)

        return { backendUnreachable: true, error: message, ok: true }
      }
    })
  }

  function removeAccount(id: string): Promise<void> {
    return enqueue(async () => {
      loadAccounts()

      if (!accounts.some(item => item.id === id)) {
        return
      }

      const nextAccounts = accounts.filter(item => item.id !== id)
      const nextActive = activeAccountId === id ? null : activeAccountId
      await persist(nextAccounts, nextActive)
      accounts = nextAccounts
      activeAccountId = nextActive

      if (cached?.id === id) {
        const previous = cached
        clearActive()
        void logoutBackend(previous).catch(error => {
          log(`[session] removed account logout failed: ${errorMessage(error)}`)
        })
      }
    })
  }

  function restoreSession(): Promise<null | SessionSnapshotPort> {
    return enqueue(async () => {
      loadAccounts()
      const selected = accounts.find(item => item.id === activeAccountId)

      if (!selected) {
        return null
      }

      try {
        return await activateCode(selected.activationCode)
      } catch (error) {
        log(`[session] restore activation failed: ${errorMessage(error)}`)

        return null
      }
    })
  }

  function getToken(): null | string {
    return cached?.token ?? null
  }

  return {
    activate,
    getSession: snapshot,
    getSelectedAccountId: () => {
      loadAccounts()

      return activeAccountId
    },
    getToken,
    listAccounts,
    logout,
    refresh,
    removeAccount,
    restoreSession,
    switchAccount
  }
}
