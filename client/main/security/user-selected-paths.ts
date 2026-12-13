import path from 'node:path'

import { trimOldest } from '@runtime'

export const MAX_SELECTED_PATHS = 256
const selected = new Map<string, string | null>()

function key(value: string) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\0\r\n]/.test(value)) {
    throw new Error('Invalid selected path')
  }

  return path.resolve(value)
}

export function registerUserSelectedPaths(paths: readonly string[], sessionId: string | null) {
  if (sessionId !== null && (typeof sessionId !== 'string' || !sessionId)) {
    throw new Error('Invalid file selection session')
  }

  if (!Array.isArray(paths) || paths.length > MAX_SELECTED_PATHS) {
    throw new Error(`Select at most ${MAX_SELECTED_PATHS} files at a time`)
  }

  const keys = paths.map(key)

  for (const file of keys) {
    selected.delete(file)
    selected.set(file, sessionId)
  }

  trimOldest(selected, MAX_SELECTED_PATHS)
}

export function assertUserSelectedPath(file: string, purpose: string, sessionId: string | null) {
  const resolved = key(file)
  const owner = selected.get(resolved)

  if (owner === undefined || owner !== sessionId) {
    throw new Error(`${purpose} failed: select the file again in this session.`)
  }

  return resolved
}

export function clearUserSelectedPaths() {
  selected.clear()
}
