import { onMount } from 'nanostores'

import { accountStorageKey, definePersistedAtom } from '@/shared/lib/storage'
import type { VoicePlaybackRecord } from '@ipc/contracts'

import { clearPendingMessages } from './pending-messages'

const READ_AT_KEY = 'da.conversation.readAt'

// 已读水位按设备保存：早于水位的消息不再提示未读，其后创建的消息仍有红点。
const chatReadAt = definePersistedAtom<{ at: number }>({
  key: READ_AT_KEY,
  fallback: { at: 0 },
  normalize: value => {
    const at = (value as { at?: unknown } | null)?.at

    return { at: typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : 0 }
  }
})

export const $chatReadAt = chatReadAt.$atom

export function markAllConversationsRead(): void {
  chatReadAt.set({ at: Date.now() })
  clearPendingMessages()
}

export function isVoiceUnread(
  record: VoicePlaybackRecord | undefined,
  timestamp: number | undefined,
  readAt: number
): boolean {
  return (
    record?.listened !== true &&
    record?.read !== true &&
    !(typeof timestamp === 'number' && timestamp > 0 && timestamp <= readAt)
  )
}

onMount($chatReadAt, () => {
  const refresh = (event: StorageEvent): void => {
    if (event.key === null || event.key === accountStorageKey(READ_AT_KEY)) {
      chatReadAt.reload()
    }
  }

  window.addEventListener('storage', refresh)

  return () => window.removeEventListener('storage', refresh)
})
