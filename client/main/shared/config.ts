import path from 'node:path'

import { ApiError } from '../../../shared/errors'
import { isRecord } from '../../../shared/is-record'

import { atomicWriteFile, preserveDamagedFile, readLocalJson } from './utils'

const FILENAME = 'desktop-config.json'

export function normalizeBaseUrl(raw: string): string {
  let parsed: URL

  try {
    parsed = new URL(raw.trim())
  } catch {
    throw invalidAddress('服务器地址无效')
  }

  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw invalidAddress('请使用不含登录信息的 HTTP 或 HTTPS 地址')
  }

  parsed.hash = ''
  parsed.search = ''

  return parsed.href.replace(/\/+$/, '')
}

function invalidAddress(message: string) {
  return new ApiError(null, { code: 'invalid_base_url', message, details: null, request_id: '' })
}

// 仅无登录会话的公共媒体可回退到上次地址。
export function readStoredBackendUrl(home: string): string | null {
  const data = readLocalJson(path.join(home, FILENAME))

  if (data === undefined) {
    return null
  }

  if (!isRecord(data) || typeof data.backendUrl !== 'string') {
    throw invalidAddress('已保存的服务器地址无效')
  }

  return normalizeBaseUrl(data.backendUrl)
}

export async function writeStoredBackendUrl(home: string, backendUrl: string): Promise<boolean> {
  if (!home) {
    return false
  }

  try {
    const url = normalizeBaseUrl(backendUrl)
    const file = path.join(home, FILENAME)
    const data = readLocalJson(file)

    if (isRecord(data) && data.backendUrl === url) {
      return true
    }

    if (data !== undefined && !isRecord(data)) {
      await preserveDamagedFile(file)
    }

    const next = { ...(isRecord(data) ? data : {}), backendUrl: url, savedAt: Date.now() }

    return await atomicWriteFile(file, JSON.stringify(next, null, 2))
  } catch (error) {
    console.warn('[config] Cannot save backend address', error instanceof Error ? error.message : 'Write failed')

    return false
  }
}
