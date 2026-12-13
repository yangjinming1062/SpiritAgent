import { $spriteConversation } from '@/features/character'
import { $busySessions, $conversationInputBusy, findConversationRuntime } from '@/features/conversation'
import { $gatewayToolsActive } from '@/shared/store/gateway'

let stopListening: (() => void) | undefined

export function syncConversationActivity(): void {
  if ($gatewayToolsActive.get()) {
    $spriteConversation.set('working')

    return
  }

  const input = $conversationInputBusy.get()
  let thinking = input.uploading
  let listening = input.recording

  for (const [id, status] of Object.entries($busySessions.get())) {
    if (status === 'queued') {
      listening = true

      continue
    }

    const runtime = findConversationRuntime(id)

    if (runtime?.isCurrent()) {
      const assistant = runtime.$chatMessageList.get().findLast(item => item.role === 'assistant')

      if (assistant && runtime.$chatMessageBodies.get()[assistant.id]?.toolName) {
        $spriteConversation.set('working')

        return
      }

      thinking = true
    }
  }

  $spriteConversation.set(thinking ? 'thinking' : listening ? 'listening' : 'idle')
}

export function bindConversationActivity(): void {
  stopListening?.()

  const stops = [
    $busySessions.listen(syncConversationActivity),
    $gatewayToolsActive.listen(syncConversationActivity),
    $conversationInputBusy.listen(syncConversationActivity)
  ]

  stopListening = () => stops.forEach(stop => stop())
  syncConversationActivity()
}

import.meta.hot?.dispose(() => stopListening?.())
