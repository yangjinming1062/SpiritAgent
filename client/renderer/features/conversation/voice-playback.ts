import { atom } from 'nanostores'

import { log } from '@/shared/lib/log'
import { registerStorageClearHandler } from '@/shared/lib/storage'
import { mediaApi } from '@/shared/platform/desktop'
import { $auth } from '@/shared/store/auth'
import { notifyError } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'
import {
  parseVoicePlaybackPatch,
  parseVoicePlaybackSnapshot,
  sameVoicePlayback,
  type VoicePlaybackChanged,
  voicePlaybackKey,
  type VoicePlaybackPatch,
  type VoicePlaybackRecord,
  type VoicePlaybackScope,
  type VoicePlaybackSnapshot
} from '@ipc/contracts'
import { awaitLocalIpc, retryLocalIpc } from '@runtime'

interface PendingPlaybackWrite {
  record: VoicePlaybackRecord
  kind: 'read' | 'progress'
  saving: boolean
}

function createPlaybackStore() {
  const $revision = atom(0)
  const $readRevision = atom(0)
  const $voicePlaybackLoaded = atom(false)
  let scope: VoicePlaybackScope | null = null
  let confirmed: VoicePlaybackSnapshot = { records: {}, revision: -1 }
  let minimumRevision = 0
  let loading: Promise<void> | undefined
  let reportedFailure = false
  const pending = new Map<string, PendingPlaybackWrite>()

  const recordFor = (key: string): VoicePlaybackRecord | undefined => pending.get(key)?.record ?? confirmed.records[key]

  function publish(readChanged = true) {
    if (readChanged) {
      $readRevision.set($readRevision.get() + 1)
    }

    $revision.set($revision.get() + 1)
  }

  function changed(key: string, previous: VoicePlaybackRecord | undefined) {
    const record = recordFor(key)

    if (previous !== record) {
      publish(!!(previous?.read || previous?.listened) !== !!(record?.read || record?.listened))
    }
  }

  // 尚未落盘的播放位置归播放中的语音条，已读和已听则合并所有窗口的确认。
  function reconcile(key: string, write: PendingPlaybackWrite) {
    const saved = confirmed.records[key]

    if (!saved) {
      return
    }

    const local = write.record

    const merged = {
      listened: local.listened || saved.listened,
      read: local.read || saved.read,
      positionSeconds: write.kind === 'progress' ? local.positionSeconds : saved.positionSeconds
    }

    if (sameVoicePlayback(saved, merged)) {
      write.record = saved
    } else if (!sameVoicePlayback(local, merged)) {
      write.record = merged
    }
  }

  function applySnapshot(snapshot: VoicePlaybackSnapshot): void {
    if (snapshot.revision <= confirmed.revision) {
      return
    }

    confirmed = snapshot

    for (const [key, write] of pending) {
      reconcile(key, write)
    }

    $voicePlaybackLoaded.set(true)
    publish()
  }

  function reportFailure(error: unknown): void {
    log.warn('voice-playback', 'Could not persist playback state', error)

    if (!reportedFailure) {
      reportedFailure = true
      notifyError(error, getStrings().chat.voice.saveFailed)
    }
  }

  function loadVoicePlayback(sessionId: string | null): void {
    const auth = $auth.get()

    const next =
      sessionId && auth.kind === 'authenticated' ? { sessionId, authSessionId: auth.snapshot.sessionId } : null

    if (scope?.sessionId === next?.sessionId && scope?.authSessionId === next?.authSessionId) {
      return
    }

    scope = next
    loading = undefined
    minimumRevision = 0
    confirmed = { records: {}, revision: -1 }
    pending.clear()
    reportedFailure = false
    $voicePlaybackLoaded.set(false)
    publish()
    void voicePlaybackReady()
  }

  async function reload(owner: VoicePlaybackScope) {
    const current = () => scope === owner && confirmed.revision < minimumRevision

    try {
      while (current()) {
        const snapshot = await retryLocalIpc(async () => {
          const saved = parseVoicePlaybackSnapshot(await mediaApi().voicePlayback.get(owner))

          if (saved.revision < minimumRevision) {
            throw new Error('Playback snapshot is behind confirmed updates')
          }

          return saved
        }, current)

        if (!snapshot || scope !== owner) {
          return
        }

        applySnapshot(snapshot)
        reportedFailure = false
      }
    } catch (error) {
      if (current()) {
        minimumRevision = confirmed.revision + 1
        reportFailure(error)
      }
    } finally {
      if (scope === owner) {
        loading = undefined
      }
    }
  }

  function voicePlaybackReady(): Promise<void> {
    if (!scope || confirmed.revision >= minimumRevision) {
      return Promise.resolve()
    }

    return (loading ??= reload(scope))
  }

  function applyPatch({ revision, key, record }: VoicePlaybackPatch) {
    if (revision <= confirmed.revision) {
      return
    }

    // 首读可能仍在途中，漏收任意一版也必须重新取全量。
    if (confirmed.revision < 0 || revision !== confirmed.revision + 1) {
      minimumRevision = Math.max(minimumRevision, revision)
      void voicePlaybackReady()

      return
    }

    const previous = recordFor(key)
    confirmed.records[key] = previous && sameVoicePlayback(previous, record) ? previous : record
    confirmed.revision = revision
    const write = pending.get(key)

    if (write) {
      reconcile(key, write)
    }

    changed(key, previous)
  }

  function persist(
    owner: VoicePlaybackScope,
    messageId: string,
    bubbleIndex: number,
    write: PendingPlaybackWrite
  ): void {
    const key = voicePlaybackKey(messageId, bubbleIndex)
    const { kind, record } = write
    const before = confirmed.revision
    write.saving = true
    const target = { ...owner, messageId, bubbleIndex }
    const update = kind === 'read' ? { ...target, kind } : { ...target, kind, ...record }

    void awaitLocalIpc(mediaApi().voicePlayback.update(update))
      .then(async reply => {
        if (owner !== scope) {
          return
        }

        const patch = parseVoicePlaybackPatch(reply)
        const saved = patch.record

        if (
          patch.key !== key ||
          patch.revision < before ||
          (patch.revision === confirmed.revision && !sameVoicePlayback(confirmed.records[key], saved)) ||
          (kind === 'progress' && saved.positionSeconds !== record.positionSeconds) ||
          (record.read && !saved.read) ||
          (record.listened && !saved.listened)
        ) {
          throw new Error('Playback update was not confirmed')
        }

        applyPatch(patch)

        if (confirmed.revision < patch.revision) {
          await voicePlaybackReady()
        }

        if (owner !== scope || pending.get(key) !== write) {
          return
        }

        if (confirmed.revision < patch.revision) {
          throw new Error('Playback synchronization missing')
        }

        pending.delete(key)
        changed(key, write.record)
        reportedFailure = false
      })
      .catch(error => {
        write.saving = false

        if (owner === scope && pending.get(key) === write) {
          reportFailure(error)
        }
      })
  }

  function captureVoiceProgress(messageId: string, bubbleIndex: number) {
    const owner = scope
    const key = voicePlaybackKey(messageId, bubbleIndex)
    let lastSaved = 0

    return (positionSeconds: number, completed: boolean, flush: boolean): void => {
      if (!owner || owner !== scope || !$voicePlaybackLoaded.get()) {
        return
      }

      if (!completed && !Number.isFinite(positionSeconds)) {
        reportFailure(new Error('Invalid playback time'))

        return
      }

      const previous = recordFor(key)

      const record = {
        listened: completed || previous?.listened === true,
        positionSeconds: completed ? 0 : Math.max(0, positionSeconds),
        read: previous?.read === true
      }

      const write: PendingPlaybackWrite = { record, kind: 'progress', saving: false }
      pending.set(key, write)
      changed(key, previous)

      if (!flush && Date.now() - lastSaved < 1000) {
        return
      }

      lastSaved = Date.now()
      persist(owner, messageId, bubbleIndex, write)
    }
  }

  function markVoiceRead(messageId: string, bubbleIndex: number): void {
    const owner = scope

    if (!owner) {
      return
    }

    const key = voicePlaybackKey(messageId, bubbleIndex)

    const apply = (): void => {
      if (owner !== scope || !$voicePlaybackLoaded.get()) {
        return
      }

      const previous = recordFor(key)
      const write = pending.get(key)

      if (confirmed.records[key]?.read === true || (write?.record.read && write.saving)) {
        return
      }

      const record = {
        listened: previous?.listened === true,
        positionSeconds: previous?.positionSeconds ?? 0,
        read: true
      }

      const next: PendingPlaybackWrite = {
        record,
        kind: write?.kind === 'progress' && !write.saving ? 'progress' : 'read',
        saving: false
      }

      pending.set(key, next)
      changed(key, previous)
      persist(owner, messageId, bubbleIndex, next)
    }

    if ($voicePlaybackLoaded.get()) {
      apply()
    } else {
      void voicePlaybackReady().then(apply)
    }
  }

  function removeVoicePlayback(sessionId: string, messageIds?: string[]): void {
    const auth = $auth.get()

    if (auth.kind !== 'authenticated' || messageIds?.length === 0) {
      return
    }

    const owner = { sessionId, authSessionId: auth.snapshot.sessionId }
    const removed = messageIds && new Set(messageIds)

    if (scope?.sessionId === sessionId) {
      for (const [key, write] of pending) {
        if (!removed || removed.has(key.split(':')[0])) {
          pending.delete(key)
          changed(key, write.record)
        }
      }
    }

    const current = () => scope?.sessionId === sessionId && scope.authSessionId === owner.authSessionId
    const before = confirmed.revision
    void awaitLocalIpc(mediaApi().voicePlayback.remove({ ...owner, messageIds }))
      .then(reply => {
        if (!current()) {
          return
        }

        const snapshot = parseVoicePlaybackSnapshot(reply)

        if (
          snapshot.revision < before ||
          Object.keys(snapshot.records).some(key => !removed || removed.has(key.split(':')[0]))
        ) {
          throw new Error('Playback removal was not confirmed')
        }

        applySnapshot(snapshot)
      })
      .catch(error => {
        if (current()) {
          reportFailure(error)
        }
      })
  }

  function receive(event: VoicePlaybackChanged) {
    if (scope?.sessionId !== event.sessionId || scope.authSessionId !== event.authSessionId) {
      return
    }

    try {
      if ('records' in event.change) {
        applySnapshot(parseVoicePlaybackSnapshot(event.change))
      } else {
        applyPatch(parseVoicePlaybackPatch(event.change))
      }
    } catch (error) {
      reportFailure(error)
    }
  }

  return {
    $voicePlaybackLoaded,
    $revision,
    $readRevision,
    recordFor,
    loadVoicePlayback,
    voicePlaybackReady,
    captureVoiceProgress,
    markVoiceRead,
    removeVoicePlayback,
    receive,
    dispose: () => {
      scope = null
      pending.clear()
    }
  }
}

export type ConversationPlaybackStore = ReturnType<typeof createPlaybackStore>
const playbackStores = new Map<string | null, ConversationPlaybackStore>()

export function getVoicePlaybackStore(sessionId: string | null): ConversationPlaybackStore {
  let store = playbackStores.get(sessionId)

  if (!store) {
    store = createPlaybackStore()
    playbackStores.set(sessionId, store)
  }

  store.loadVoicePlayback(sessionId)

  return store
}

export function releaseVoicePlaybackStore(sessionId: string | null): void {
  playbackStores.get(sessionId)?.dispose()
  playbackStores.delete(sessionId)
}

export function voicePlaybackReady(sessionId: string | null): Promise<void> {
  return getVoicePlaybackStore(sessionId).voicePlaybackReady()
}

export function captureVoiceProgress(messageId: string, bubbleIndex: number, sessionId: string | null) {
  return getVoicePlaybackStore(sessionId).captureVoiceProgress(messageId, bubbleIndex)
}

export function markVoiceRead(messageId: string, bubbleIndex: number, sessionId: string | null): void {
  getVoicePlaybackStore(sessionId).markVoiceRead(messageId, bubbleIndex)
}

export function removeVoicePlayback(sessionId: string, messageIds?: string[]): void {
  getVoicePlaybackStore(sessionId).removeVoicePlayback(sessionId, messageIds)
}

export function bindVoicePlaybackUpdates(): () => void {
  return mediaApi().voicePlayback.onChanged(event => {
    playbackStores.get(event?.sessionId)?.receive(event)
  })
}

registerStorageClearHandler(() => {
  for (const store of playbackStores.values()) {
    store.dispose()
  }

  playbackStores.clear()
})
