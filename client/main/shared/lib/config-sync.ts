import { type DesktopPrefsHydrated, normalizeUiTheme, type SpiritAgentUiTheme } from '@ipc/contracts'
import { errorMessage } from '@runtime'

import { ApiError } from '../../../../shared/errors'
import { isRecord } from '../../../../shared/is-record'
import type { BackendClientPort, BackendConnection } from '../backend-port'
import { createSerialQueue } from '../utils'

import * as store from './runner-config-store'
import { pickSyncedFields } from './synced-config'

const FLUSH_DEBOUNCE_MS = 1500
const RETRY_BACKOFF_INITIAL_MS = 5000
const RETRY_BACKOFF_MAX_MS = 60000

export interface ConfigSyncDeps {
  createBackendClient: (options: { baseUrl: string }) => BackendClientPort
  ensureBackend: () => Promise<BackendConnection>
  getCurrentAccountId: () => string | null
  getCurrentToken: () => string | null
  isRetryableError: (error: unknown) => boolean
  log: (chunk: string) => void
  onHydrated: (payload: DesktopPrefsHydrated) => void
}

export interface ConfigSync {
  applyServerVoice: (accountId: string, voiceId: string, isCurrentAuth: () => boolean) => Promise<boolean>
  currentAccount: () => string | null
  onLocalChange: () => void
  handleAuthUserChanged: (accountId: string | null) => Promise<void>
  forgetAccount: (accountId: string) => Promise<void>
  flush: () => Promise<void>
}

interface AccountSync {
  accountId: string
  acceptedServerVoices: Map<string, Promise<boolean>>
  backoffMs: number
  controller: AbortController
  needsHydration: boolean
  ready: boolean
  serverRevision: number
  task?: Promise<void>
  timer?: NodeJS.Timeout
}

/** 从配置镜像构造渲染层实际消费的 prefs-hydrated 载荷。 */
export function buildPrefsHydratedFromConfig(config: Record<string, unknown>): DesktopPrefsHydrated {
  return {
    accountId: store.mirrorAccountId(config),
    companion: isRecord(config.companion) ? config.companion : {},
    language: typeof config.language === 'string' && config.language.length > 0 ? config.language : null
  }
}

/** 主进程水合后的主题投影；与渲染层偏好广播分开，仅供主进程副作用使用。 */
export function uiThemeFromConfig(config: Record<string, unknown>): SpiritAgentUiTheme | undefined {
  const theme = isRecord(config.ui) ? config.ui.theme : undefined

  return typeof theme === 'string' && theme.length > 0 ? normalizeUiTheme(theme) : undefined
}

export function createConfigSync(deps: ConfigSyncDeps): ConfigSync {
  const enqueueSync = createSerialQueue()
  let active: AccountSync | null = null
  let client: BackendClientPort | null = null

  function backendClient(baseUrl: string): BackendClientPort {
    if (!client || client.baseUrl !== baseUrl) {
      client = deps.createBackendClient({ baseUrl })
    }

    return client
  }

  function isCurrent(scope: AccountSync): boolean {
    return scope === active && scope.accountId === deps.getCurrentAccountId()
  }

  function schedule(scope: AccountSync, delay: number): void {
    if (!isCurrent(scope) || scope.timer) {
      return
    }

    scope.timer = setTimeout(() => {
      scope.timer = undefined
      void synchronize(scope)
    }, delay)
    scope.timer.unref()
  }

  function retry(scope: AccountSync): void {
    schedule(scope, scope.backoffMs)
    scope.backoffMs = Math.min(scope.backoffMs * 2, RETRY_BACKOFF_MAX_MS)
  }

  async function syncAccount(scope: AccountSync): Promise<void> {
    while (isCurrent(scope)) {
      const upload = store.pendingSyncedUpload(scope.accountId)

      if (!upload && !scope.needsHydration) {
        return
      }

      let conn: BackendConnection

      try {
        conn = await deps.ensureBackend()
      } catch (error) {
        if (isCurrent(scope)) {
          deps.log(`[config-sync] reaching backend failed: ${errorMessage(error)}`)
          retry(scope)
        }

        return
      }

      if (!isCurrent(scope) || !conn.token) {
        return
      }

      const backend = backendClient(conn.baseUrl)
      const headers = { Authorization: `Bearer ${conn.token}` }

      try {
        if (upload) {
          await backend.invoke('config.put_config', { body: { config: upload.fields } }, { headers })

          try {
            await upload.confirm()
          } catch (error) {
            deps.log(`[config-sync] saving upload confirmation failed: ${errorMessage(error)}`)
            retry(scope)

            return
          }
        } else {
          const revision = scope.serverRevision
          const currentRead = (): boolean => isCurrent(scope) && revision === scope.serverRevision
          const res = await backend.invoke('config.get_config', {}, { headers, signal: scope.controller.signal })
          const cloud = pickSyncedFields(res.config ?? {})

          try {
            await store.applyCloudMirror(scope.accountId, cloud, currentRead)
          } catch (error) {
            if (isCurrent(scope)) {
              deps.log(`[config-sync] saving preferences mirror failed: ${errorMessage(error)}`)
              retry(scope)
            }

            return
          }

          if (!currentRead()) {
            continue
          }

          scope.needsHydration = false
          const voiceId = cloud['companion.voice_id']

          if (typeof voiceId === 'string' && voiceId && !scope.acceptedServerVoices.has(voiceId)) {
            scope.acceptedServerVoices.set(voiceId, Promise.resolve(true))
          }

          deps.onHydrated(buildPrefsHydratedFromConfig(store.read()))
        }
      } catch (error) {
        const token = deps.getCurrentToken()

        if (error instanceof ApiError && error.isLoginExpired && token && token !== conn.token && isCurrent(scope)) {
          continue
        }

        throw error
      }

      scope.backoffMs = RETRY_BACKOFF_INITIAL_MS
    }
  }

  function synchronize(scope: AccountSync): Promise<void> {
    if (!scope.ready || !isCurrent(scope)) {
      return Promise.resolve()
    }

    if (scope.task) {
      return scope.task
    }

    clearTimeout(scope.timer)
    scope.timer = undefined
    // 串行提交后再取云端基线，换号时已发出的旧请求先结算，未确认的修改保留在原账户。
    scope.task = enqueueSync(() => syncAccount(scope))
      .catch(error => {
        if (isCurrent(scope)) {
          deps.log(`[config-sync] synchronizing preferences failed: ${errorMessage(error)}`)

          if (deps.isRetryableError(error)) {
            retry(scope)
          }
        }
      })
      .finally(() => {
        scope.task = undefined
      })

    return scope.task
  }

  async function applyServerVoice(accountId: string, voiceId: string, isCurrentAuth: () => boolean): Promise<boolean> {
    const scope = active

    if (!scope || scope.accountId !== accountId || !isCurrent(scope) || !isCurrentAuth()) {
      return false
    }

    const current = (): boolean => isCurrent(scope) && isCurrentAuth()

    // 候选引用不可变。用户之后改选的音色不能被重复事件覆盖。
    const previous = scope.acceptedServerVoices.get(voiceId)

    if (previous) {
      return (await previous) && current()
    }

    scope.serverRevision++

    const task = store.applyServerVoice(accountId, voiceId, current).then(
      () => {
        if (!current()) {
          scope.acceptedServerVoices.delete(voiceId)

          return false
        }

        const companion = store.read().companion

        if (isRecord(companion) && companion.voice_id === voiceId) {
          deps.onHydrated({ accountId, companion: { voice_id: voiceId } })
        }

        if (store.hasPendingSyncedField(accountId, 'companion.voice_id')) {
          schedule(scope, FLUSH_DEBOUNCE_MS)
        }

        return true
      },
      error => {
        scope.acceptedServerVoices.delete(voiceId)
        deps.log(`[config-sync] server voice persistence failed: ${errorMessage(error)}`)
        scope.needsHydration = true
        retry(scope)

        return false
      }
    )

    scope.acceptedServerVoices.set(voiceId, task)

    return task
  }

  function stopActive(): void {
    if (active) {
      clearTimeout(active.timer)
      active.controller.abort()
      active = null
    }
  }

  async function handleAuthUserChanged(accountId: string | null): Promise<void> {
    if (active && active.accountId === accountId) {
      void synchronize(active)

      return
    }

    stopActive()

    if (accountId === null) {
      return
    }

    const scope: AccountSync = {
      accountId,
      acceptedServerVoices: new Map(),
      backoffMs: RETRY_BACKOFF_INITIAL_MS,
      controller: new AbortController(),
      needsHydration: true,
      ready: false,
      serverRevision: 0
    }

    active = scope

    try {
      await store.selectSyncedAccount(accountId, () => isCurrent(scope))
    } catch (error) {
      deps.log(`[config-sync] account isolation persistence failed: ${errorMessage(error)}`)
    }

    scope.ready = true
    void synchronize(scope)
  }

  return {
    applyServerVoice,
    currentAccount: deps.getCurrentAccountId,
    onLocalChange: () => {
      if (active) {
        schedule(active, FLUSH_DEBOUNCE_MS)
      }
    },
    handleAuthUserChanged,
    forgetAccount: async accountId => {
      if (active?.accountId === accountId) {
        stopActive()
      }

      await store.forgetSyncedAccount(accountId)
    },
    flush: () => (active ? synchronize(active) : Promise.resolve())
  }
}
