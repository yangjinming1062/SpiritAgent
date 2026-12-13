import { atom } from 'nanostores'

import { $whisperOpen } from '@/shared/store/chat-visibility'

export const $whisperOffset = atom<{ dx: number; dy: number } | null>(null)

export function toggleWhisper(): void {
  $whisperOpen.set(!$whisperOpen.get())
}
