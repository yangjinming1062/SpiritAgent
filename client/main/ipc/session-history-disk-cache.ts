import fsp from 'node:fs/promises'
import path from 'node:path'

import type { SessionHistorySnapshot } from '@ipc/contracts'

import { isRecord } from '../../../shared/is-record'
import { isResourceId } from '../../../shared/resource-id'
import { atomicWriteFile, isAccountId } from '../shared/utils'

import { createAccountQueue } from './account-queue'

// 快照 messages 只保留展示所需的 SessionMessage 形状；主进程不做业务投影。
export interface SessionHistoryDiskCache {
  clear: (accountId: string) => Promise<void>
  get: (accountId: string, sessionId: string) => Promise<null | SessionHistorySnapshot>
  remove: (accountId: string, sessionId: string) => Promise<void>
  save: (accountId: string, sessionId: string, snapshot: SessionHistorySnapshot) => Promise<void>
}

export interface SessionHistoryDiskCacheOptions {
  spiritagentHome: string
}

function parseSnapshot(value: unknown): SessionHistorySnapshot {
  if (
    !isRecord(value) ||
    (value.info !== undefined && (!isRecord(value.info) || !isRecord(value.info.settings))) ||
    !Array.isArray(value.messages) ||
    !value.messages.every(
      message =>
        isRecord(message) &&
        isResourceId(message.id) &&
        (message.content_type === 'text' ||
          message.content_type === 'multimodal_v1' ||
          (message.content_type === 'companion_reply' &&
            Array.isArray(message.bubbles) &&
            message.bubbles.every(isRecord)))
    )
  ) {
    throw new Error('Invalid session history snapshot')
  }

  const { info, messages } = value as unknown as SessionHistorySnapshot

  return { info, messages }
}

export function createSessionHistoryDiskCache({
  spiritagentHome
}: SessionHistoryDiskCacheOptions): SessionHistoryDiskCache {
  const cacheRoot = path.resolve(spiritagentHome, 'cache', 'sessions')
  const queue = createAccountQueue()

  function accountDir(accountId: string): string {
    return path.join(cacheRoot, accountId)
  }

  function sessionPath(accountId: string, sessionId: string): string {
    return path.join(accountDir(accountId), `${sessionId}.json`)
  }

  function isSafe(accountId: string, sessionId: string): boolean {
    return isAccountId(accountId) && isResourceId(sessionId)
  }

  async function get(accountId: string, sessionId: string): Promise<null | SessionHistorySnapshot> {
    if (!isSafe(accountId, sessionId)) {
      return null
    }

    const isCurrent = queue.generation(accountId)

    try {
      await queue.clearing(accountId)
      const raw = await fsp.readFile(sessionPath(accountId, sessionId), 'utf8')

      if (!isCurrent()) {
        return null
      }

      let decoded: unknown

      try {
        decoded = JSON.parse(raw)
      } catch {
        throw new Error('Malformed session history JSON')
      }

      return parseSnapshot(decoded)
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') {
        return null
      }

      throw error
    }
  }

  async function save(accountId: string, sessionId: string, snapshot: SessionHistorySnapshot): Promise<void> {
    if (!isSafe(accountId, sessionId)) {
      throw new Error('Invalid history cache identity')
    }

    const parsed = parseSnapshot(snapshot)

    const file = sessionPath(accountId, sessionId)

    await queue.enqueue(accountId, sessionId, async isCurrent => {
      if (isCurrent()) {
        await atomicWriteFile(file, JSON.stringify(parsed), isCurrent)
      }
    })
  }

  async function remove(accountId: string, sessionId: string): Promise<void> {
    if (!isSafe(accountId, sessionId)) {
      return
    }

    // 走同一写入队列：避免在途 save 在 rm 之后落盘，复活已删快照。
    await queue.enqueue(accountId, sessionId, async isCurrent => {
      if (isCurrent()) {
        await fsp.rm(sessionPath(accountId, sessionId), { force: true })
      }
    })
  }

  function clear(accountId: string): Promise<void> {
    return isAccountId(accountId)
      ? queue.clear(accountId, accountDir(accountId))
      : Promise.reject(new Error('Invalid history cache account'))
  }

  return {
    clear,
    get,
    remove,
    save
  }
}
