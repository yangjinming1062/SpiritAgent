import { atom, map } from 'nanostores'

import {
  persistString,
  registerCompanionStorageKey,
  registerStorageClearHandler,
  registerStorageRestoreHandler,
  storedString
} from '@/shared/lib/storage'

import type { ApiSchemas } from '../../../../shared/api.generated'

import type { ChatUndoDraft, ProactiveBubbleState } from './chat-runtime-types'

export const CHAT_SESSION_ID_KEY = registerCompanionStorageKey('da.companion.chatSessionId')
const COMPANION_SESSION_ID_KEY = registerCompanionStorageKey('da.companion.companionSessionId')
export const FLUSH_DEBOUNCE_MS = 4000

let idCounter = 0
export const nextChatMessageId = (): string => `m${++idCounter}`

let bubbleTimer: ReturnType<typeof setTimeout> | null = null
// 主会话加载、列表与主动投递共同校准陪伴归属。
export const $companionSessionId = atom<string | null>(storedString(COMPANION_SESSION_ID_KEY))

export function setCompanionSessionId(id: string): void {
  $companionSessionId.set(id)
  persistString(COMPANION_SESSION_ID_KEY, id)
}

// 撤回和被拒的输入归来源会话，等该会话的可编辑视图重新挂载再领取。
export const $returnedDrafts = map<Record<string, ChatUndoDraft[]>>()

export function returnChatDraft(draft: ChatUndoDraft) {
  const existing = $returnedDrafts.get()[draft.session_id] ?? []
  $returnedDrafts.setKey(draft.session_id, [draft, ...existing])
}

export function returnUndoAnchor(sessionId: string, anchor: ApiSchemas['UndoAnchor']) {
  returnChatDraft({
    session_id: sessionId,
    text: anchor.text,
    replyTo: anchor.reply_to,
    pending: anchor.attachments.map(image => ({ type: 'image', value: image.url }))
  })
}

export const $proactiveBubble = atom<ProactiveBubbleState | null>(null)
export const $pendingExternalAttachment = atom<string[]>([])

export function pushExternalAttachment(paths: string[]): void {
  $pendingExternalAttachment.set([...$pendingExternalAttachment.get(), ...paths])
}

export function setProactiveBubble(state: ProactiveBubbleState | null, lingerMs?: number): void {
  if (bubbleTimer) {
    clearTimeout(bubbleTimer)
    bubbleTimer = null
  }

  $proactiveBubble.set(state)

  if (state && lingerMs != null && lingerMs > 0) {
    bubbleTimer = setTimeout(() => {
      bubbleTimer = null
      $proactiveBubble.set(null)
    }, lingerMs)
  }
}

export function showMediaHint(text: string, sessionId?: string): void {
  setProactiveBubble(sessionId ? { text, sessionId } : { text }, 8000)
}

registerStorageClearHandler(() => {
  setProactiveBubble(null)
  $companionSessionId.set(null)
  $pendingExternalAttachment.set([])
  $returnedDrafts.set({})
})
registerStorageRestoreHandler(() => {
  $companionSessionId.set(storedString(COMPANION_SESSION_ID_KEY))
})
