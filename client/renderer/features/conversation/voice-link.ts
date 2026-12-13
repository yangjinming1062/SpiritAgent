import { type Atom, atom, map } from 'nanostores'

import type { AudioPlaybackFailure } from '@/features/speech'
import { createPort } from '@/shared/lib/port'
import { registerStorageClearHandler } from '@/shared/lib/storage'

const idle = { playing: null, loading: null, paused: null }
export const $voiceActivity = atom<Record<keyof typeof idle, string | null>>(idle)
export const $voiceBarFailedIds = map<Record<string, AudioPlaybackFailure>>({})

registerStorageClearHandler(() => {
  $voiceActivity.set(idle)
  $voiceBarFailedIds.set({})
})

function updateActivity(kind: keyof typeof idle, id: string | null): void {
  const current = $voiceActivity.get()

  if (current[kind] !== id) {
    $voiceActivity.set({ ...current, [kind]: id })
  }
}

export const setVoiceBarPlaying = (id: string | null) => updateActivity('playing', id)
export const setVoiceBarLoading = (id: string | null) => updateActivity('loading', id)
export const setVoiceBarPaused = (id: string | null) => updateActivity('paused', id)

export function setVoiceBarFailed(id: string, failure: AudioPlaybackFailure | undefined): void {
  $voiceBarFailedIds.setKey(id, failure)
}

export function activeVoiceMessageId(): string | null {
  const { playing, loading, paused } = $voiceActivity.get()

  return playing ?? loading ?? paused
}

export interface ConversationVoiceSink {
  cancel(sessionId?: string | null, reason?: 'selection'): void
  enqueue(messageIds: string[], receivedAt?: number | null): void
}

const voiceSinkPort = createPort<ConversationVoiceSink>('conversation voice sink')

export const setConversationVoiceSink = voiceSinkPort.bind
export const conversationVoiceSink = voiceSinkPort.get

export interface VoiceBarControl {
  $autoplay: Atom<boolean>
  markRead(messageId: string): void
  restart(messageId: string): void
  setAutoplay(value: boolean): void
  toggle(messageId: string): void
}

const voiceBarControlPort = createPort<VoiceBarControl>('voice bar control')

export const setVoiceBarControl = voiceBarControlPort.bind
export const voiceBarControl = voiceBarControlPort.get
