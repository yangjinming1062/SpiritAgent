import { atom, computed } from 'nanostores'

import { registerStorageClearHandler } from '@/shared/lib/storage'

import { $spriteStageShown, $surfaceOpen } from './surfaces'

export const $whisperOpen = atom<boolean>(false)
export const $desktopChatActive = atom(false)
export const $mainChatActive = atom(false)

export const $chatVisible = computed(
  [$surfaceOpen, $whisperOpen, $desktopChatActive, $mainChatActive, $spriteStageShown],
  (surface, whisper, desktop, main, sprite) => desktop || (main && surface) || (whisper && sprite)
)

registerStorageClearHandler(() => {
  $whisperOpen.set(false)
  $desktopChatActive.set(false)
  $mainChatActive.set(false)
})
