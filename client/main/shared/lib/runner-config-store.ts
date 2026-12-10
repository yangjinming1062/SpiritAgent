import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import log from 'electron-log/main'

import { errorMessage } from '@runtime'

import { isJsonValue, type JsonValue } from '../../../../shared/errors'
import { isRecord } from '../../../../shared/is-record'
import { createSerialQueue, isAccountId, RunnerNotConnectedError, safeReadJson } from '../utils'

import { writePrivateConfig } from './private-config-file'
import {
  clearSyncedFields,
  isSafeConfigKey,
  pickSyncedFields,
  readPendingFields,
  type SyncedFields
} from './synced-config'

const FILENAME = 'desktop-settings.json'

type PendingEdits = Record<string, { value: JsonValue }>

let storePath: null | string = null
let config: Record<string, unknown> = {}
let pendingByAccount = new Map<string, PendingEdits>()
let mirrorNeedsWrite = false

// 串行化各写入入口的内存修改、落盘与推送。
const enqueue = createSerialQueue()

// 同步协调：由 Runner host 设置的 pushTarget，以及 config-sync.ts 的 cloudSync 委托。
let pushTarget: null | ((config: Record<string, unknown>) => Promise<unknown> | void) = null
interface CloudSyncDelegate {
  currentAccount: () => string | null
  onLocalChange: () => void
}

let cloudSync: CloudSyncDelegate | null = null

export function init({ spiritagentHome }: { spiritagentHome: null | string }): void {
  storePath = spiritagentHome ? path.join(spiritagentHome, FILENAME) : null
  const parsed = storePath ? safeReadJson<unknown>(storePath) : null
  config = isRecord(parsed) ? parsed : {}
  const stamp = config.sync
  const pending = isRecord(stamp) ? stamp.pending : undefined
  pendingByAccount = new Map()
  mirrorNeedsWrite = false

  if (isRecord(pending)) {
    for (const [accountId, value] of Object.entries(pending)) {
      const fields = readPendingFields(value)

      if (isAccountId(accountId) && Object.keys(fields).length) {
        pendingByAccount.set(accountId, createPendingEdits(fields))
      }
    }
  }

  if (isRecord(stamp)) {
    delete stamp.pending
  }
}

/** 变更必须经由本模块的串行写入口进行。 */
export function read(): Record<string, unknown> {
  return config
}

export function setPushTarget(fn: null | ((config: Record<string, unknown>) => Promise<unknown> | void)): void {
  pushTarget = typeof fn === 'function' ? fn : null
}

export function setCloudSync(delegate: CloudSyncDelegate | null): void {
  cloudSync = delegate
}

export function mirrorAccountId(value = config): string | null {
  const stamp = value.sync

  return isRecord(stamp) && typeof stamp.account_id === 'string' ? stamp.account_id : null
}

function createPendingEdits(fields: SyncedFields): PendingEdits {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, { value }]))
}

function pendingValues(edits: PendingEdits): SyncedFields {
  return Object.fromEntries(Object.entries(edits).map(([key, edit]) => [key, edit.value]))
}

export function hasPendingSyncedField(accountId: string, key: string): boolean {
  return Object.hasOwn(pendingByAccount.get(accountId) ?? {}, key)
}

function withPending(accountId: string, fields: PendingEdits): Map<string, PendingEdits> {
  const next = new Map(pendingByAccount)

  if (Object.keys(fields).length) {
    next.set(accountId, fields)
  } else {
    next.delete(accountId)
  }

  return next
}

async function persist(value = config, pending = pendingByAccount): Promise<void> {
  if (storePath) {
    // 账户待上传修改与镜像一起提交，且只留在私有文件，不经 IPC 或 Runner 传给其他进程。
    const disk = pending.size
      ? {
          ...value,
          sync: {
            account_id: mirrorAccountId(value),
            pending: Object.fromEntries([...pending].map(([accountId, edits]) => [accountId, pendingValues(edits)]))
          }
        }
      : value

    await writePrivateConfig(storePath, JSON.stringify(disk, null, 2))
  }

  mirrorNeedsWrite = false
}

async function pushRunnerConfig(): Promise<void> {
  // Runner 未连接时跳过：连接后的 runner_ready 握手会推送完整配置；其他推送失败记录原因。
  if (pushTarget) {
    try {
      await pushTarget(config)
    } catch (error) {
      if (!(error instanceof RunnerNotConnectedError)) {
        log.warn('[runner-config] pushing config to runner failed:', error)
      }
    }
  }
}

/** 本地编辑落盘后才发布镜像和待上传修改。 */
function changeLocked<T>(change: (config: Record<string, unknown>) => T, pushRunner = true): Promise<T> {
  const accountId = cloudSync?.currentAccount() ?? null
  const sameAccount = (): boolean => (cloudSync?.currentAccount() ?? null) === accountId

  const saved = enqueue(async () => {
    if (!sameAccount()) {
      throw new Error('The account changed before settings were saved.')
    }

    const next = structuredClone(config)
    const result = change(next)
    let pending = pendingByAccount

    if (accountId) {
      const previousFields = pickSyncedFields(config)

      const changed = Object.entries(pickSyncedFields(next)).filter(
        ([key, value]) => !isDeepStrictEqual(previousFields[key], value)
      )

      if (changed.length) {
        if (mirrorAccountId() !== accountId) {
          throw new Error('The account settings are still loading.')
        }

        pending = withPending(accountId, {
          ...pendingByAccount.get(accountId),
          ...createPendingEdits(Object.fromEntries(changed))
        })
      }
    }

    const shouldNotify = pending !== pendingByAccount

    await persist(next, pending)
    config = next
    pendingByAccount = pending

    if (shouldNotify && sameAccount()) {
      cloudSync?.onLocalChange()
    }

    return result
  })

  return saved.then(async result => {
    if (pushRunner && sameAccount() && (!accountId || mirrorAccountId() === accountId)) {
      await pushRunnerConfig()
    }

    return result
  })
}

function applyFields(target: Record<string, unknown>, fields: SyncedFields): void {
  for (const [key, value] of Object.entries(fields)) {
    setIn(target, key.split('.'), value)
  }
}

/** 云端基线与待上传修改在同一次串行任务内合并。云端缺失的已保存项随待上传修改补齐。 */
export async function applyCloudMirror(
  accountId: string,
  cloud: SyncedFields,
  isCurrent: () => boolean
): Promise<void> {
  const applied = await enqueue(async () => {
    if (!isCurrent() || mirrorAccountId() !== accountId) {
      return false
    }

    const pending = pendingByAccount.get(accountId) ?? {}

    const missing = Object.entries(pickSyncedFields(config)).filter(
      ([key]) => !Object.hasOwn(cloud, key) && !Object.hasOwn(pending, key)
    )

    const queued = { ...pending, ...createPendingEdits(Object.fromEntries(missing)) }
    const next = structuredClone(config)
    applyFields(next, cloud)
    applyFields(next, pendingValues(queued))

    const changed = !isDeepStrictEqual(config, next)

    if (changed || missing.length || mirrorNeedsWrite) {
      const nextPending = withPending(accountId, queued)
      await persist(next, nextPending)
      config = next
      pendingByAccount = nextPending
    }

    return true
  })

  // 已落盘的读取可能因服务端更新失效，后续水合仍须让 Runner 核对当前配置。
  if (applied && isCurrent()) {
    void pushRunnerConfig()
  }
}

/** 云端已接受的音色替换旧的本地意图，正在上传的旧值返回后仍需补交新值。 */
export async function applyServerVoice(accountId: string, voiceId: string, isCurrent: () => boolean): Promise<void> {
  await enqueue(async () => {
    if (!isCurrent() || mirrorAccountId() !== accountId) {
      return
    }

    const field = 'companion.voice_id'
    const pending = pendingByAccount.get(accountId) ?? {}
    const pendingEdit = pending[field]
    const previous = pickSyncedFields(config)[field]

    if (previous === voiceId && (!pendingEdit || pendingEdit.value === voiceId)) {
      if (mirrorNeedsWrite) {
        await persist()
      }

      return
    }

    const next = structuredClone(config)
    applyFields(next, { [field]: voiceId })
    config = next
    mirrorNeedsWrite = true

    if (pendingEdit && pendingEdit.value !== voiceId) {
      pendingByAccount = withPending(accountId, { ...pending, [field]: { value: voiceId } })
    }

    await persist()
  })
}

/** 回执结算原账户中本次发送的编辑，保留之后的编辑（即使值相同）。 */
export function pendingSyncedUpload(accountId: string): { fields: SyncedFields; confirm: () => Promise<void> } | null {
  const sent = pendingByAccount.get(accountId)

  if (!sent) {
    return null
  }

  return {
    fields: pendingValues(sent),
    confirm: () =>
      enqueue(async () => {
        const edits = Object.entries(pendingByAccount.get(accountId) ?? {})
        const remaining = edits.filter(([key, edit]) => sent[key] !== edit)

        if (remaining.length !== edits.length) {
          const updated = withPending(accountId, Object.fromEntries(remaining))
          await persist(config, updated)
          pendingByAccount = updated
        }
      })
  }
}

export async function patch(
  keyPath: readonly (number | string)[],
  value: unknown
): Promise<{ error?: string; ok: boolean }> {
  if (!Array.isArray(keyPath) || keyPath.length === 0) {
    return { error: 'path must be a non-empty array', ok: false }
  }

  if (keyPath[0] === 'sync' || !keyPath.every(isSafeKey)) {
    return { error: 'path contains an invalid key', ok: false }
  }

  if (!isJsonValue(value)) {
    return { error: 'value must be JSON data', ok: false }
  }

  return mutate(target => setIn(target, keyPath, value))
}

/** fn 串行变更配置；fn 抛错或落盘失败时恢复原镜像并返回失败，与 `patch` 一致。`pushRunner: false` 时只落盘、不推送 Runner。 */
export async function mutate<T>(
  fn: (config: Record<string, unknown>) => T,
  { pushRunner = true }: { pushRunner?: boolean } = {}
): Promise<{ error?: string; mutated?: T; ok: boolean }> {
  if (typeof fn !== 'function') {
    return { error: 'mutate requires a function', ok: false }
  }

  try {
    return { mutated: await changeLocked(fn, pushRunner), ok: true }
  } catch (err: unknown) {
    return { error: errorMessage(err), ok: false }
  }
}

/** 换号时同步镜像与账号一起切换，保留当前账号的离线编辑和本机设置。 */
export async function selectSyncedAccount(accountId: string, isCurrent: () => boolean): Promise<void> {
  await enqueue(async () => {
    if (!isCurrent() || mirrorAccountId() === accountId) {
      return
    }

    const next = structuredClone(config)
    clearSyncedFields(next)
    applyFields(next, pendingValues(pendingByAccount.get(accountId) ?? {}))
    next.sync = { account_id: accountId }
    config = next
    mirrorNeedsWrite = true
    await persist()
  })
}

export async function forgetSyncedAccount(accountId: string): Promise<void> {
  await enqueue(async () => {
    const ownsMirror = mirrorAccountId() === accountId

    if (!ownsMirror && !pendingByAccount.has(accountId)) {
      if (mirrorNeedsWrite) {
        await persist()
      }

      return
    }

    if (ownsMirror) {
      const next = structuredClone(config)
      clearSyncedFields(next)
      delete next.sync
      config = next
    }

    pendingByAccount = withPending(accountId, {})
    mirrorNeedsWrite = true
    await persist()
  })
}

export function getDisabledToolsets(): Set<string> {
  const disabled = isRecord(config.toolsets) ? config.toolsets.disabled : undefined

  return new Set(
    Array.isArray(disabled)
      ? disabled
          .filter((id): id is string => typeof id === 'string')
          .map(id => id.trim())
          .filter(Boolean)
      : []
  )
}

// 路径段来自渲染层：只接受字符串键与数组下标，并拒绝能触及原型链的键，避免污染主进程对象原型。
function isSafeKey(key: unknown): key is number | string {
  if (typeof key === 'number') {
    return Number.isInteger(key) && key >= 0
  }

  return typeof key === 'string' && isSafeConfigKey(key)
}

// 只沿自有属性下行，继承成员不当作已有的嵌套对象。
function ownChild(obj: Record<string, unknown>, key: number | string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined
}

function setIn(obj: Record<string, unknown>, keyPath: readonly (number | string)[], value: unknown): void {
  let cursor: Record<string, unknown> = obj

  for (let i = 0; i < keyPath.length - 1; i++) {
    const k = keyPath[i]
    let next = ownChild(cursor, k)

    if (next == null || typeof next !== 'object') {
      next = {}
      cursor[k] = next
    }

    cursor = next as Record<string, unknown>
  }

  cursor[keyPath[keyPath.length - 1]] = value
}
