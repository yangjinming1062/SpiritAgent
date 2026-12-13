import {
  $effectiveTier,
  $responsePreference,
  $spriteSpeaking,
  isCharacterStageVisible,
  observeCharacterStageVisibility
} from '@/features/character'
import { $proactiveBubble, setProactiveBubble } from '@/features/conversation'
import { speak } from '@/features/speech'
import { $surfaceRole } from '@/shared/store/surfaces'

export function isSpriteOverlayVisible(): boolean {
  return $surfaceRole.get() === 'sprite' && isCharacterStageVisible()
}

export async function speakProactive(text: string): Promise<void> {
  const bubble = { text: text.trim() }
  const tier = $effectiveTier.get()

  if (!bubble.text || tier === 'still' || !isSpriteOverlayVisible()) {
    return
  }

  if (tier !== 'autonomous' || $responsePreference.get() === 'text') {
    setProactiveBubble(bubble, 8000)

    return
  }

  // 旧朗读只取消自己的音频，不能在新消息或换号后恢复旧气泡。
  setProactiveBubble(bubble)
  $spriteSpeaking.set(true)
  const controller = new AbortController()

  const interrupt = () => {
    controller.abort()
    $spriteSpeaking.set(false)
  }

  const stops = [
    $proactiveBubble.listen(interrupt),
    $effectiveTier.listen(interrupt),
    $responsePreference.listen(interrupt),
    observeCharacterStageVisibility(visible => {
      if (!visible) {
        interrupt()
      }
    })
  ]

  let ok = false

  try {
    ok = await speak(bubble.text, controller.signal)
  } finally {
    stops.forEach(stop => stop())

    if (!controller.signal.aborted) {
      $spriteSpeaking.set(false)
    }

    if ($proactiveBubble.get() === bubble) {
      setProactiveBubble(controller.signal.aborted ? null : bubble, ok ? 4200 : 5000)
    }
  }
}
