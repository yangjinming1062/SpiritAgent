import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import log from 'electron-log/main'

import type { SettingsSaveResult } from '@ipc/contracts'
import { errorMessage } from '@runtime'

import { isJsonValue, type JsonValue } from '../../../../shared/errors'
import { isRecord } from '../../../../shared/is-record'
import { isAccountId } from '../../../shared/accounts'
import { createSerialQueue, preserveDamagedFile, readLocalJson, RunnerNotConnectedError } from '../utils'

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
let damaged = false
let runnerPending = false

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
  runnerPending = false
  let parsed: unknown

  try {
    parsed = storePath ? readLocalJson(storePath) : undefined
  } catch {
    parsed = null
  }

  damaged = parsed !== undefined && !isRecord(parsed)
  config = isRecord(parsed) ? parsed : {}
  const stamp = config.sync
  const pending = isRecord(stamp) ? stamp.pending : undefined
  pendingByAccount = new Map()
  mirrorNeedsWrite = false

  if ((stamp !== undefined && !isRecord(stamp)) || (pending !== undefined && !isRecord(pending))) {
    damaged = true
  }

  if (isRecord(pending)) {
    for (const [accountId, value] of Object.entries(pending)) {
      const fields = readPendingFields(value)

      if (!isAccountId(accountId) || !isRecord(value) || Object.keys(value).length !== Object.keys(fields).length) {
        damaged = true
      }

      if (isAccountId(accountId) && Object.keys(fields).length) {
        pendingByAccount.set(accountId, createPendingEdits(fields))
      }
    }
  }

  if (damaged) {
    log.warn('[runner-config] Local config could not be fully restored, preserving original before save')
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

    if (damaged) {
      await preserveDamagedFile(storePath)
      damaged = false
    }

    await writePrivateConfig(storePath, JSON.stringify(disk, null, 2))
  }

  mirrorNeedsWrite = false
}

async function pushRunnerConfig(): Promise<boolean> {
  try {
    await pushTarget?.(config)
    runnerPending = false

    return true
  } catch (error) {
    // 离线时下次握手会推送全量配置。已连接但未确认的变更允许原值重试。
    if (error instanceof RunnerNotConnectedError) {
      return true
    }

    runnerPending = true
    log.warn('[runner-config] Apply failed:', error)

    return false
  }
}

async function changeLocked(
  change: (config: Record<string, unknown>) => void,
  pushRunner: boolean,
  isCurrent?: () => boolean
): Promise<void> {
  const accountId = cloudSync?.currentAccount() ?? null
  const sameAccount = (): boolean => (cloudSync?.currentAccount() ?? null) === accountId

  await enqueue(async () => {
    if (!sameAccount() || isCurrent?.() === false) {
      throw new Error('The account changed before settings were saved.')
    }

    const next = structuredClone(config)
    change(next)

    if (isDeepStrictEqual(config, next) && !mirrorNeedsWrite) {
      pushRunner = pushRunner && runnerPending

      return
    }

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
  })

  if (pushRunner && sameAccount() && (!accountId || mirrorAccountId() === accountId) && !(await pushRunnerConfig())) {
    throw new Error('Saved locally. Runner did not confirm the change.')
  }
}

export function applyFields(target: Record<string, unknown>, fields: SyncedFields): void {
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
  value: unknown,
  options?: MutationOptions
): Promise<SettingsSaveResult> {
  if (!Array.isArray(keyPath) || keyPath.length === 0) {
    return { error: 'path must be a non-empty array', ok: false }
  }

  if (keyPath[0] === 'sync' || !keyPath.every(isSafeKey)) {
    return { error: 'path contains an invalid key', ok: false }
  }

  if (!isJsonValue(value)) {
    return { error: 'value must be JSON data', ok: false }
  }

  return mutate(target => setIn(target, keyPath, value), options)
}

interface MutationOptions {
  isCurrent?: () => boolean
  pushRunner?: boolean
}

export async function mutate(
  change: (config: Record<string, unknown>) => void,
  { pushRunner = true, isCurrent }: MutationOptions = {}
): Promise<SettingsSaveResult> {
  try {
    await changeLocked(change, pushRunner, isCurrent)

    return { ok: true }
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
    return Number.isSafeInteger(key) && key >= 0
  }

  return typeof key === 'string' && !!key && !/[.\0]/.test(key) && isSafeConfigKey(key)
}

function setIn(target: Record<string, unknown>, path: readonly (number | string)[], value: unknown): void {
  let node = target

  for (const [index, key] of path.entries()) {
    if (Array.isArray(node) ? typeof key !== 'number' || key > node.length : typeof key !== 'string') {
      throw new Error('Invalid config array index')
    }

    if (index === path.length - 1) {
      node[key] = value

      return
    }

    if (!Object.hasOwn(node, key) || node[key] == null) {
      node[key] = typeof path[index + 1] === 'number' ? [] : {}
    }

    const next = node[key]

    if (!isRecord(next) && !Array.isArray(next)) {
      throw new Error('A setting cannot also be a group')
    }

    node = next as Record<string, unknown>
  }
}
