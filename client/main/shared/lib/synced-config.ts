import { isJsonValue, type JsonValue } from '../../../../shared/errors'
import { isRecord } from '../../../../shared/is-record'

const SYNCED_SECTIONS = new Set([
  'toolsets',
  'browser',
  'security',
  'tool_output',
  'computer_use',
  'file_state',
  'companion',
  'shortcuts',
  'ui'
])

const LOCAL_BROWSER_FIELD = 'profile_dir'
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** 与后端偏好存储使用同样的点键语义，数组作为单个值结算。 */
export type SyncedFields = Record<string, JsonValue>

export function isSafeConfigKey(key: string): boolean {
  return !FORBIDDEN_KEYS.has(key)
}

function isSyncedPath(parts: string[]): boolean {
  const [section, field] = parts

  return (
    (parts.length === 1
      ? section === 'language'
      : SYNCED_SECTIONS.has(section) && !(section === 'browser' && field === LOCAL_BROWSER_FIELD)) &&
    parts.every(part => part.length > 0 && isSafeConfigKey(part))
  )
}

export function readPendingFields(value: unknown): SyncedFields {
  return isRecord(value)
    ? Object.fromEntries(
        Object.entries(value).filter(
          (entry): entry is [string, JsonValue] =>
            isSyncedPath(entry[0].split('.')) && !isRecord(entry[1]) && isJsonValue(entry[1])
        )
      )
    : {}
}

export function cloudFields(config: unknown): SyncedFields {
  if (!isRecord(config) || [...SYNCED_SECTIONS].some(name => name in config && !isRecord(config[name]))) {
    throw new Error('Invalid preferences document')
  }

  return pickSyncedFields(config)
}

export function pickSyncedFields(config: Record<string, unknown>): SyncedFields {
  const fields: SyncedFields = {}

  function collect(value: Record<string, unknown>, parents: string[]): void {
    for (const [key, child] of Object.entries(value)) {
      if (
        !key ||
        key.includes('.') ||
        !isSafeConfigKey(key) ||
        (parents[0] === 'browser' && key === LOCAL_BROWSER_FIELD && parents.length === 1)
      ) {
        continue
      }

      const parts = [...parents, key]

      if (isRecord(child)) {
        collect(child, parts)
      } else if (isJsonValue(child)) {
        fields[parts.join('.')] = child
      }
    }
  }

  for (const section of SYNCED_SECTIONS) {
    const value = config[section]

    if (isRecord(value)) {
      collect(value, [section])
    }
  }

  if (
    config.language !== null &&
    config.language !== undefined &&
    !isRecord(config.language) &&
    isJsonValue(config.language)
  ) {
    fields.language = config.language
  }

  return fields
}

export function clearSyncedFields(config: Record<string, unknown>): void {
  const browser = config.browser

  for (const section of SYNCED_SECTIONS) {
    delete config[section]
  }

  delete config.language

  if (isRecord(browser) && Object.hasOwn(browser, LOCAL_BROWSER_FIELD)) {
    config.browser = { [LOCAL_BROWSER_FIELD]: browser[LOCAL_BROWSER_FIELD] }
  }
}
