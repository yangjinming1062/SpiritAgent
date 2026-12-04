import path from 'node:path'

import log from 'electron-log/main'

import { errorMessage } from '@runtime'

import { isJsonValue } from '../../../../shared/gateway'
import { isRecord } from '../../../../shared/is-record'
import { createSerialQueue, RunnerNotConnectedError, safeReadJson } from '../utils'

import { writePrivateConfig } from './private-config-file'

const FILENAME = 'desktop-settings.json'

let storePath: null | string = null
let config: Record<string, unknown> = {}

// 串行化各写入入口的内存修改、落盘与推送。
const enqueue = createSerialQueue()

// 同步协调：由 Runner host 设置的 pushTarget，以及 config-sync.ts 的 cloudSync 委托。
let pushTarget: null | ((config: Record<string, unknown>) => Promise<unknown> | void) = null
let cloudSync: null | { onLocalChange: (config: Record<string, unknown>) => void } = null

export function init({ spiritagentHome }: { spiritagentHome: null | string }): void {
  const filename = spiritagentHome ? path.join(spiritagentHome, FILENAME) : null
  storePath = filename

  const parsed = filename ? safeReadJson<unknown>(filename) : null
  config = isRecord(parsed) ? parsed : {}

  if (filename && removeRetiredSettings(config)) {
    // 首次同步前清理内存镜像，磁盘迁移与后续配置写入共用串行队列。
    const serialized = JSON.stringify(config, null, 2)
    void enqueue(() => writePrivateConfig(filename, serialized)).catch(error => {
      log.warn('[runner-config] could not remove retired settings:', error)
    })
  }
}

function removeRetiredSettings(config: Record<string, unknown>): boolean {
  const hadSkills = Object.hasOwn(config, 'skills')
  delete config.skills

  const toolsets = config.toolsets

  if (!isRecord(toolsets) || !Array.isArray(toolsets.disabled) || !toolsets.disabled.includes('skills_system')) {
    return hadSkills
  }

  toolsets.disabled = toolsets.disabled.filter(id => id !== 'skills_system')

  return true
}

/** 跨调用共享同一引用；变更必须经由本模块的串行写入口进行。*/
export function read(): Record<string, unknown> {
  return config
}

export function setPushTarget(fn: null | ((config: Record<string, unknown>) => Promise<unknown> | void)): void {
  pushTarget = typeof fn === 'function' ? fn : null
}

export function setCloudSync(delegate: null | { onLocalChange: (config: Record<string, unknown>) => void }): void {
  cloudSync = delegate
}

// notifyCloud: false 用于云端水合与账户隔离写入，不通知云同步，防止回环。
async function persistAndPush({
  notifyCloud = true,
  pushRunner = true
}: { notifyCloud?: boolean; pushRunner?: boolean } = {}): Promise<void> {
  if (storePath) {
    await writePrivateConfig(storePath, JSON.stringify(config, null, 2))
  }

  // Runner 未连接时跳过：连接后的 runner_ready 握手会推送完整配置；其他推送失败记录原因。
  if (pushRunner && pushTarget) {
    try {
      await pushTarget(config)
    } catch (error) {
      if (!(error instanceof RunnerNotConnectedError)) {
        log.warn('[runner-config] pushing config to runner failed:', error)
      }
    }
  }

  if (notifyCloud) {
    cloudSync?.onLocalChange(config)
  }
}

/** 串行修改并落盘；change 抛错或落盘失败时恢复原镜像并重新抛出：调用方已收到失败，未保存的修改不能随后续写入悄悄生效。 */
function changeLocked<T>(change: (config: Record<string, unknown>) => T, pushRunner = true): Promise<T> {
  return enqueue(async () => {
    const previous = structuredClone(config)

    try {
      const result = change(config)
      await persistAndPush({ pushRunner })

      return result
    } catch (error) {
      config = previous

      throw error
    }
  })
}

/** 云端水合入口：sections 是按同步节白名单与本地合并后的整节（保留本机专属键）及归属戳，整节替换进镜像（其余节与本机机密原样保留），落盘并推 runner，不触发云同步委托。落盘失败时保留已写入内存的云端值并抛出：云端是真源，恢复本地旧值会让之后的上传用旧值覆盖云端较新的设置。 */
export async function applyCloudMirror(
  sections: Record<string, unknown>,
  isCurrent: () => boolean = () => true
): Promise<void> {
  if (!sections || typeof sections !== 'object') {
    return
  }

  await enqueue(async () => {
    if (!isCurrent()) {
      return
    }

    Object.assign(config, sections)
    await persistAndPush({ notifyCloud: false })
  })
}

/** 已在云端保存的单键更新：在串行队列内合并，避免覆盖并发偏好编辑；落盘失败仍保留云端值。 */
export async function applyCloudValue(
  keyPath: readonly string[],
  value: unknown,
  isCurrent: () => boolean
): Promise<void> {
  await enqueue(async () => {
    if (!isCurrent()) {
      return
    }

    let previous: unknown = config

    for (const key of keyPath) {
      previous =
        previous && typeof previous === 'object' ? ownChild(previous as Record<string, unknown>, key) : undefined
    }

    if (previous === value) {
      return
    }

    setIn(config, keyPath, value)
    await persistAndPush({ notifyCloud: false })
  })
}

export async function patch(
  keyPath: readonly (number | string)[],
  value: unknown
): Promise<{ error?: string; ok: boolean }> {
  if (!Array.isArray(keyPath) || keyPath.length === 0) {
    return { error: 'path must be a non-empty array', ok: false }
  }

  if (!keyPath.every(isSafeKey)) {
    return { error: 'path contains an invalid key', ok: false }
  }

  if (!isJsonValue(value)) {
    return { error: 'value must be JSON data', ok: false }
  }

  await changeLocked(target => setIn(target, keyPath, value))

  return { ok: true }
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

/** 账户隔离：删除 keys 对应的同步节与原始值键，并把归属戳写入 `sync` 节；不推 Runner，也不触发云同步委托。先改内存再落盘，落盘失败时保留清理结果并抛出：镜像不能因写盘失败继续持有上个账户的设置或归属，磁盘上残留的旧归属在下次启动或换号时按不匹配再次清理。 */
export async function clearSyncedMirror(
  keys: readonly string[],
  stamp: Record<string, unknown>,
  isCurrent: () => boolean = () => true
): Promise<void> {
  await enqueue(async () => {
    if (!isCurrent()) {
      return
    }

    for (const key of keys) {
      delete config[key]
    }

    config.sync = stamp
    await persistAndPush({ notifyCloud: false, pushRunner: false })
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
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

function isSafeKey(key: unknown): key is number | string {
  if (typeof key === 'number') {
    return Number.isInteger(key) && key >= 0
  }

  return typeof key === 'string' && !FORBIDDEN_KEYS.has(key)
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
