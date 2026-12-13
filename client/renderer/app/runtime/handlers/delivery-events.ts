import { isSpriteOverlayVisible, speakProactive } from '@/app/workflows/proactive-delivery'
import { openSessionSurface } from '@/app/workflows/session-delivery'
import { $effectiveTier } from '@/features/character'
import {
  findConversationRuntime,
  invalidateSessionHistory,
  pendingReplyText,
  rememberPendingMessage,
  rememberProactiveMessage,
  setCompanionSessionId,
  showMediaHint,
  syncMediaDelivery
} from '@/features/conversation'
import { type GatewayEvent } from '@/shared/lib/gateway-protocol'
import { $chatVisible } from '@/shared/store/chat-visibility'
import { notify } from '@/shared/store/notifications'
import { $surfaceScreenLocked } from '@/shared/store/surfaces'
import { getStrings } from '@/shared/strings'

import { isResourceId } from '../../../../../shared/resource-id'

// 主动消息与通知投递：companion.message / system.notification / 视频任务完成。提醒是否出现由打扰档位、锁屏与聊天可见性共同裁决；精灵旁提示另需精灵实际可见，不可见时由未读承接。

export function handleDeliveryEvent(event: GatewayEvent): void {
  switch (event.type) {
    case 'message.media_delivery': {
      void syncMediaDelivery(event.payload)

      break
    }

    case 'companion.message': {
      const payload = event.payload
      const bubbles = payload.bubbles

      if (!payload.session_id || !isResourceId(payload.message_id)) {
        break
      }

      const { preview: displayText, pending: pendingText } = pendingReplyText(undefined, bubbles)

      if (payload.is_main) {
        setCompanionSessionId(payload.session_id)
      }

      const live =
        payload.notify_desktop &&
        event.voiceReceivedAt !== null &&
        $effectiveTier.get() !== 'still' &&
        !$surfaceScreenLocked.get()

      const updated = rememberProactiveMessage(payload, pendingText, !live)
      const runtime = findConversationRuntime(payload.session_id)
      runtime?.finalizeCompanionReply(bubbles, payload.message_id, undefined, true, payload.timestamp)

      runtime?.setReplyQuote(payload.message_id, payload.reply_to)

      if (live && updated) {
        runtime?.enqueueCompanionVoices(payload.message_id, bubbles, { receivedAt: event.voiceReceivedAt })
      }

      if (live && updated && displayText && isSpriteOverlayVisible()) {
        if (payload.gesture_at) {
          if (Date.now() - Date.parse(payload.gesture_at) < 15_000 && !$surfaceScreenLocked.get()) {
            if (payload.read_aloud) {
              void speakProactive(displayText)
            } else {
              showMediaHint(displayText, payload.session_id)
            }
          }
        } else {
          showMediaHint(displayText, payload.session_id)
        }
      }

      break
    }

    case 'system.notification': {
      const payload = event.payload
      const message = payload.message.trim()

      if (message) {
        const sessionId = payload.session_id
        const sys = getStrings().notifications.system
        notify({
          kind: payload.kind,
          title: payload.title || sys.scheduledTask,
          message,
          durationMs: payload.kind === 'error' ? 0 : undefined,
          action: sessionId
            ? {
                label: sys.view,
                onClick: () => {
                  void openSessionSurface(sessionId)
                }
              }
            : undefined
        })
      }

      break
    }

    case 'video_gen.queue': {
      const payload = event.payload

      if (payload.session_id && payload.media_id) {
        invalidateSessionHistory(payload.session_id)
        findConversationRuntime(payload.session_id)?.updateVideoQueue(payload.media_id, payload.video_queue)
      }

      break
    }

    case 'video_gen.completed': {
      // 后台视频任务完成（WSEvent outbox 路径，信封不带 session_id，载荷自带）。
      const { session_id: sessionId, media } = event.payload

      if (!media.length) {
        break
      }

      const sys = getStrings().notifications.system
      const message = sys.videoReady

      if (sessionId) {
        rememberPendingMessage(sessionId, message)
      }

      const runtime = sessionId ? findConversationRuntime(sessionId) : undefined

      if (runtime) {
        runtime.pushMediaMessage(media)
      } else if (!$surfaceScreenLocked.get()) {
        // 正在看别的会话或轻语时用通知承载跳转；对话界面收起且精灵可见时用精灵气泡提示。
        if ($chatVisible.get() && sessionId) {
          notify({
            kind: 'success',
            message,
            action: {
              label: sys.view,
              onClick: () => {
                void openSessionSurface(sessionId)
              }
            }
          })
        } else if (isSpriteOverlayVisible()) {
          showMediaHint(message, sessionId ?? undefined)
        }
      }

      break
    }

    case 'video_gen.failed': {
      const payload = event.payload

      if (payload.session_id && payload.status_text && payload.status_message_id) {
        findConversationRuntime(payload.session_id)?.pushStatusPill(
          'status_media_failed',
          payload.status_text,
          payload.status_message_id
        )
        rememberPendingMessage(payload.session_id, payload.status_text)
      }

      break
    }

    default:
      break
  }
}
