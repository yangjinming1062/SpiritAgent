import fsp from 'node:fs/promises'
import path from 'node:path'
import { setImmediate } from 'node:timers/promises'

import type { SessionHistorySnapshot } from '@ipc/contracts'

import type { SessionSnapshot } from '../../../shared/gateway'
import { isRecord } from '../../../shared/is-record'
import { validHistoryMessages, validSessionInfo } from '../../../shared/message-content'
import { isResourceId } from '../../../shared/resource-id'
import { isAccountId } from '../../shared/accounts'
import { atomicWriteFile } from '../shared/utils'

import { createAccountQueue } from './account-queue'

export type SessionHistoryDiskCache = ReturnType<typeof createSessionHistoryDiskCache>

export interface SessionHistoryDiskCacheOptions {
  spiritagentHome: string
}

function parseSnapshot(value: unknown): SessionHistorySnapshot {
  if (
    !isRecord(value) ||
    (value.info !== undefined && !validSessionInfo(value.info)) ||
    !validHistoryMessages(value.messages)
  ) {
    throw new Error('Invalid session history snapshot')
  }

  return { info: value.info, messages: value.messages }
}

export function createSessionHistoryDiskCache({ spiritagentHome }: SessionHistoryDiskCacheOptions) {
  const cacheRoot = path.resolve(spiritagentHome, 'cache', 'sessions')
  const queue = createAccountQueue()
  const reads = new Map<string, symbol>()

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

    return queue.enqueue(accountId, sessionId, async isCurrent => {
      if (!isCurrent()) {
        return null
      }

      try {
        const raw = await fsp.readFile(sessionPath(accountId, sessionId), 'utf8')

        return isCurrent() ? parseSnapshot(JSON.parse(raw)) : null
      } catch (error) {
        if (isRecord(error) && error.code === 'ENOENT') {
          return null
        }

        if (error instanceof SyntaxError) {
          throw new Error('Malformed session history JSON')
        }

        throw error
      }
    })
  }

  function write(accountId: string, sessionId: string, snapshot: SessionHistorySnapshot) {
    const file = sessionPath(accountId, sessionId)
    reads.delete(file)

    return queue.enqueue(accountId, sessionId, async isCurrent => {
      // 先向窗口交付，较大的 JSON 不阻塞本次 IPC 回执。
      await setImmediate()

      if (isCurrent()) {
        await atomicWriteFile(file, JSON.stringify(snapshot), isCurrent)
      }
    })
  }

  async function save(accountId: string, sessionId: string, snapshot: SessionHistorySnapshot) {
    if (!isSafe(accountId, sessionId)) {
      throw new Error('Invalid history cache identity')
    }

    await write(accountId, sessionId, parseSnapshot(snapshot))
  }

  // 网关已校验快照。合并读取只保存一次，期间有编辑、失效或清理时丢弃旧读取。
  async function synchronize(accountId: string, sessionId: string, read: () => Promise<SessionSnapshot>) {
    if (!isSafe(accountId, sessionId)) {
      throw new Error('Invalid history cache identity')
    }

    const file = sessionPath(accountId, sessionId)
    const owner = Symbol()
    reads.set(file, owner)

    try {
      const snapshot = await read()

      if (reads.get(file) === owner) {
        const { info, messages } = snapshot
        void write(accountId, sessionId, { info, messages }).catch(error => {
          console.warn('[session-history] Could not persist snapshot:', error)
        })
      }

      return snapshot
    } finally {
      if (reads.get(file) === owner) {
        reads.delete(file)
      }
    }
  }

  async function remove(accountId: string, sessionId: string): Promise<void> {
    if (!isSafe(accountId, sessionId)) {
      return
    }

    reads.delete(sessionPath(accountId, sessionId))
    await queue.enqueue(accountId, sessionId, async isCurrent => {
      if (isCurrent()) {
        await fsp.rm(sessionPath(accountId, sessionId), { force: true })
      }
    })
  }

  async function clear(accountId: string) {
    if (!isAccountId(accountId)) {
      throw new Error('Invalid history cache account')
    }

    const dir = accountDir(accountId)

    for (const file of reads.keys()) {
      if (path.dirname(file) === dir) {
        reads.delete(file)
      }
    }

    await queue.clear(accountId, dir)
  }

  return { clear, flush: queue.flush, get, remove, save, synchronize }
}
