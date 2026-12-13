import fsp from 'node:fs/promises'
import path from 'node:path'

import {
  parseVoicePlaybackSnapshot,
  sameVoicePlayback,
  type VoicePlaybackChanged,
  voicePlaybackKey,
  type VoicePlaybackSnapshot,
  type VoicePlaybackUpdate
} from '@ipc/contracts'
import { trimOldest } from '@runtime'

import { isResourceId } from '../../../shared/resource-id'
import { isAccountId } from '../../shared/accounts'
import { atomicWriteFile } from '../shared/utils'

import { createAccountQueue } from './account-queue'

interface PlaybackAccess {
  accountId: string
  sessionId: string
  isCurrent: () => boolean
  publish: (change: VoicePlaybackChanged['change']) => void
}

export function createVoicePlaybackStore({ spiritagentHome }: { spiritagentHome: string }) {
  const root = path.join(spiritagentHome, 'cache', 'voice-playback')
  const snapshots = new Map<string, VoicePlaybackSnapshot>()
  const queue = createAccountQueue()

  function snapshotOf(state: VoicePlaybackSnapshot): VoicePlaybackSnapshot {
    return { revision: state.revision, records: { ...state.records } }
  }

  function transact<T extends VoicePlaybackChanged['change']>(
    access: PlaybackAccess,
    apply: (state: VoicePlaybackSnapshot) => T
  ): Promise<T | null> {
    const { accountId, sessionId, isCurrent } = access

    if (!isAccountId(accountId) || !isResourceId(sessionId)) {
      throw new Error('Invalid voice playback scope')
    }

    const key = `${accountId}:${sessionId}`
    const file = path.join(root, accountId, `${sessionId}.json`)

    return queue.enqueue(accountId, sessionId, async sameAccountGeneration => {
      const current = (): boolean => sameAccountGeneration() && isCurrent()

      if (!current()) {
        return null
      }

      let snapshot = snapshots.get(key)

      if (!snapshot) {
        try {
          snapshot = parseVoicePlaybackSnapshot(JSON.parse(await fsp.readFile(file, 'utf8')))
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error
          }

          snapshot = { records: {}, revision: 0 }
        }
      }

      if (!current()) {
        return null
      }

      // 同会话串行独占。修改前移出缓存，落盘失败自动从原文件恢复。
      snapshots.delete(key)
      const revision = snapshot.revision
      const result = apply(snapshot)
      const changed = snapshot.revision !== revision

      if (changed) {
        if (!Number.isSafeInteger(snapshot.revision)) {
          throw new Error('Invalid voice playback revision')
        }

        if (!(await atomicWriteFile(file, JSON.stringify(snapshot), current)) || !current()) {
          return null
        }
      }

      snapshots.set(key, snapshot)
      trimOldest(snapshots, 32)

      if (changed) {
        access.publish(result)
      }

      return result
    })
  }

  return {
    get: (access: PlaybackAccess) => transact(access, snapshotOf),
    update: (access: PlaybackAccess, update: VoicePlaybackUpdate) =>
      transact(access, snapshot => {
        const key = voicePlaybackKey(update.messageId, update.bubbleIndex)
        const old = snapshot.records[key]

        // 读文字不能把另一个窗口的最新断点退回旧位置。
        const record =
          update.kind === 'read'
            ? { read: true, listened: old?.listened ?? false, positionSeconds: old?.positionSeconds ?? 0 }
            : {
                read: update.read || old?.read === true,
                listened: update.listened || old?.listened === true,
                positionSeconds: update.positionSeconds
              }

        if (!sameVoicePlayback(old, record)) {
          snapshot.records[key] = record
          snapshot.revision++
        }

        return { key, record, revision: snapshot.revision }
      }),
    remove: (access: PlaybackAccess, messageIds?: string[]) => {
      const removed = messageIds && new Set(messageIds)

      return transact(access, snapshot => {
        let changed = false

        for (const key of Object.keys(snapshot.records)) {
          if (!removed || removed.has(key.split(':')[0])) {
            delete snapshot.records[key]
            changed = true
          }
        }

        if (changed) {
          snapshot.revision++
        }

        return snapshotOf(snapshot)
      })
    },
    flush: queue.flush,
    clear: (accountId: string): Promise<void> => {
      if (!isAccountId(accountId)) {
        return Promise.reject(new Error('Invalid voice playback account'))
      }

      for (const key of snapshots.keys()) {
        if (key.startsWith(`${accountId}:`)) {
          snapshots.delete(key)
        }
      }

      return queue.clear(accountId, path.join(root, accountId))
    }
  }
}

export type VoicePlaybackStore = ReturnType<typeof createVoicePlaybackStore>
