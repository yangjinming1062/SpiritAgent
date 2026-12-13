import { syncConversationActivity } from '@/app/workflows/conversation-activity'
import { isSpriteOverlayVisible } from '@/app/workflows/proactive-delivery'
import { applyServerVoiceUpdate, onAppearanceChanged, triggerFootGlowPulse } from '@/features/character'
import {
  type ConversationRuntime,
  findConversationRuntime,
  getConversationRuntime,
  handleConversationEvent,
  invalidateSessionHistory,
  onSessionListChanged,
  onTopicFeedbackUpdated,
  refreshConversation
} from '@/features/conversation'
import { onOutfitEvent } from '@/features/creation'
import { onActionEvent } from '@/features/creation/actions'
import { onSceneEvent } from '@/features/creation/environment'
import { enqueueInteraction, handleVisualEvent, refreshVisualPresentation } from '@/features/creation/visuals'
import { handleLifeUpdated } from '@/features/life'
import { onJournalEvent } from '@/features/life/diary'
import { invalidateVoiceCatalog } from '@/features/speech'
import type { GatewayEvent } from '@/shared/lib/gateway-protocol'
import { log } from '@/shared/lib/log'
import { $auth } from '@/shared/store/auth'
import { $resourceChange } from '@/shared/store/gateway'
import { notify } from '@/shared/store/notifications'
import { $surfaceRole, visualSurface } from '@/shared/store/surfaces'
import { getStrings } from '@/shared/strings'

import { $devMode, pushDevLog } from './dev-log'
import { handleDeliveryEvent } from './handlers/delivery-events'
import { handleToolComplete, handleToolStart } from './handlers/tool-dispatch'

/** 会话事件只改所属会话投影；精灵活动与反馈脉冲等跨功能表现由应用层在此应用。 */
function dispatchConversationEvent(event: GatewayEvent, runtime: ConversationRuntime): void {
  const effects = handleConversationEvent(event, runtime, { spriteOverlayVisible: isSpriteOverlayVisible })

  if (effects.syncActivity) {
    syncConversationActivity()
  }

  if (effects.footGlow === 'completed') {
    triggerFootGlowPulse('completed', 1200)
  } else if (effects.footGlow === 'failed') {
    triggerFootGlowPulse('failed', 2000)
  }
}

function turnRequestId(event: GatewayEvent): string | null {
  switch (event.type) {
    case 'message.start':

    case 'message.delta':

    case 'message.reasoning.delta':

    case 'message.break':

    case 'message.bubble':

    case 'message.complete':

    case 'error':

    case 'tool.start':

    case 'tool.complete':
      return event.payload.request_id

    default:
      return null
  }
}

export function handleGatewayEvent(event: GatewayEvent): void {
  if ($auth.get().kind !== 'authenticated') {
    return
  }

  if ($devMode.get()) {
    pushDevLog(event.type, JSON.stringify(event.payload ?? {}))
  }

  // 语音与媒体 outbox 事件在载荷中标识会话，其余会话事件使用信封路由。
  const sessionId =
    event.type === 'message.voice' || event.type === 'message.media' || event.type === 'session.call_recorded'
      ? event.payload.session_id
      : event.session_id

  let runtime = sessionId ? findConversationRuntime(sessionId) : undefined

  // 侧栏不持有会话正文。后台回合开始时才创建运行态，终态后由会话存储释放。
  if (sessionId && !runtime) {
    if (
      (event.type === 'session.state' && event.payload.running) ||
      (event.type === 'session.snapshot' && event.payload.info.running)
    ) {
      runtime = getConversationRuntime(sessionId)
    } else if (
      event.type === 'message.edited' ||
      event.type === 'message.deleted' ||
      event.type === 'message.replaced' ||
      (event.type === 'command.result' && event.payload.result.status === 'ok' && event.payload.result.hydrate)
    ) {
      invalidateSessionHistory(sessionId)
    }
  }

  if (runtime) {
    const accepted =
      event.type === 'message.bubble' && event.coveredBySnapshot
        ? runtime.acceptsCoveredVoice(event.payload.request_id, event.coveredBySnapshot)
        : runtime.acceptsTurnEvent(turnRequestId(event) ?? undefined)

    if (!accepted) {
      return
    }
  }

  switch (event.type) {
    case 'companion.action.updated':
      onActionEvent()

      break

    case 'companion.topic_feedback.updated':
      onTopicFeedbackUpdated(event.payload)

      break

    case 'session.list_changed':
      onSessionListChanged(event.payload)

      break
    case 'session.call_recorded': {
      const id = event.payload.session_id
      invalidateSessionHistory(id)

      if (runtime) {
        const session = runtime

        const refresh = () =>
          void refreshConversation(session, id, session.isCurrent).catch(error => {
            if (!session.isCurrent()) {
              return
            }

            log.warn('voice-call', 'Could not refresh call history', error)
            const t = getStrings()
            notify({
              kind: 'error',
              message: t.chat.nav.loadFailed,
              action: { label: t.common.retry, onClick: refresh }
            })
          })

        refresh()
      }

      break
    }

    case 'session.snapshot':

    case 'session.state':

    case 'message.start':

    case 'message.delta':

    case 'message.reasoning.delta':

    case 'message.break':

    case 'message.bubble':

    case 'message.persisted':

    case 'message.complete':

    case 'message.deleted':

    case 'message.edited':

    case 'message.replaced':

    case 'command.result':

    case 'error':
      if (runtime) {
        dispatchConversationEvent(event, runtime)
      }

      break

    case 'message.media_delivery':
      if (typeof sessionId === 'string') {
        invalidateSessionHistory(sessionId)
      }

      handleDeliveryEvent(event)

      break

    case 'message.audio':

    case 'message.voice':
    case 'message.media': {
      if (typeof sessionId === 'string') {
        invalidateSessionHistory(sessionId)
      }

      if (runtime) {
        dispatchConversationEvent(event, runtime)
      }

      break
    }

    case 'compress.completed': {
      const payload = event.payload

      if (sessionId && payload.subtype === 'compress_summary') {
        invalidateSessionHistory(sessionId)
      }

      if (runtime) {
        dispatchConversationEvent(event, runtime)
      }

      break
    }

    case 'tool.start':
      if (runtime) {
        handleToolStart(event, runtime)
      }

      break

    case 'tool.complete':
      if (runtime) {
        handleToolComplete(runtime)
      }

      break

    case 'media.review.updated':

    case 'memory.changed':
      $resourceChange.set(event)

      break

    case 'companion.voice.updated':
      // 声音选择同时影响角色偏好与语音目录，由应用层各调一次。
      applyServerVoiceUpdate(event.payload.voice_id)
      invalidateVoiceCatalog()

      break

    case 'companion.visual_identity.updated':

    case 'companion.appearance_preparation.updated':
      onAppearanceChanged()

      break

    case 'companion.outfit.updated':
      // 衣柜状态变化（重绘草稿/确认转正/穿着翻转/删除）只作刷新触发，列表端点仍是真相源。
      onOutfitEvent()

      break

    case 'companion.life.updated':
      handleLifeUpdated()

      break

    case 'companion.message':

    case 'system.notification':

    case 'video_gen.completed':

    case 'video_gen.queue':

    case 'video_gen.failed':
      handleDeliveryEvent(event)

      break

    case 'companion.scene.updated':
      onSceneEvent()
      // 环境就绪或删除会改变当前舞台引用的素材，读取一次最新呈现才能换掉旧背景。
      void refreshVisualPresentation()

      break

    case 'companion.diary.created':

    case 'companion.diary.read':
      onJournalEvent(event)

      break

    case 'companion.rhythm.updated':

    case 'companion.visual.presentation_updated':
      void refreshVisualPresentation()

      break

    case 'companion.visual.updated':

    case 'companion.visual.initial_requested':
      handleVisualEvent(event.type, event.payload)

      break
    case 'companion.reaction': {
      const { visual_id, version, occurred_at } = event.payload

      const eventId =
        event.stream_id !== undefined && event.seq !== undefined
          ? `${event.stream_id}:${event.seq}`
          : `${occurred_at}:${visual_id}:${version}`

      const visual = { visual_id, version }
      const occurredAt = Date.parse(occurred_at)

      const surface = visualSurface()
      const role = $surfaceRole.get()

      if (surface !== 'none' && role === (surface === 'life' ? 'main' : surface)) {
        enqueueInteraction(visual, eventId, occurredAt)
      }

      break
    }

    case 'companion.visual.play':
      handleVisualEvent(event.type, event.payload)

      break

    case 'companion.visual.playback':
      handleVisualEvent(event.type, event.payload)

      break

    default:
      break
  }
}
