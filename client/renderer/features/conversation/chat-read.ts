import { atom, onMount } from 'nanostores'

import {
  accountStorageKey,
  registerCompanionStorageKey,
  registerStorageClearHandler,
  registerStorageRestoreHandler,
  storageFailure
} from '@/shared/lib/storage'
import type { VoicePlaybackRecord } from '@ipc/contracts'

import { createInboxReadPositions, isNewMessage } from '../../../../shared/companion-inbox'

const READ_KEY = registerCompanionStorageKey('da.conversation.readThrough')

function readPrefix(): string | null {
  return accountStorageKey(READ_KEY)
}

const positions = createInboxReadPositions(readPrefix, storageFailure)
export const $chatReadThrough = atom(positions.get('all'))

function refreshBoundary(): void {
  $chatReadThrough.set(positions.get('all'))
}

registerStorageClearHandler(() => {
  positions.clear()
  $chatReadThrough.set(undefined)
})
registerStorageRestoreHandler(refreshBoundary)

export function isChatReadStorageKey(key: string): boolean {
  const prefix = readPrefix()

  return prefix !== null && key.startsWith(prefix + ':')
}

export function advanceChatReadBoundary(messageId: string | null | undefined): void {
  if (messageId) {
    positions.advance('all', messageId)
    refreshBoundary()
  }
}

export function isProactiveUnread(sessionId: string, messageId: string): boolean {
  return isNewMessage(messageId, positions.get('all')) && isNewMessage(messageId, positions.get(sessionId))
}

export function advanceSessionReadBoundary(sessionId: string, messageId: string): void {
  positions.advance(sessionId, messageId)
}

export function isVoiceUnread(
  record: VoicePlaybackRecord | undefined,
  messageId: string | undefined,
  readThroughId: string | undefined
): boolean {
  return record?.listened !== true && record?.read !== true && (!messageId || isNewMessage(messageId, readThroughId))
}

onMount($chatReadThrough, () => {
  refreshBoundary()

  const refresh = (event: StorageEvent): void => {
    if (event.key === null || event.key === readPrefix() + ':all') {
      refreshBoundary()
    }
  }

  window.addEventListener('storage', refresh)

  return () => window.removeEventListener('storage', refresh)
})
