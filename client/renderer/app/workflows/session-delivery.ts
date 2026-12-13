import { $companionSessionId } from '@/features/conversation'
import { $whisperOpen } from '@/shared/store/chat-visibility'
import { $surfaceOpen, $surfaceRole, requestOpenSurface } from '@/shared/store/surfaces'

// 精灵旁的陪伴提醒进入轻语，其余提醒定位唯一主对话。
export async function openSessionSurface(sessionId: string): Promise<boolean> {
  if (sessionId === $companionSessionId.get() && $surfaceRole.get() === 'sprite' && !$surfaceOpen.get()) {
    $whisperOpen.set(true)

    return true
  }

  return requestOpenSurface({ location: { page: 'chat' }, focus: { page: 'chat', sessionId } })
}
