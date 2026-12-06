import type { CompanionBubble } from '@protocol'

import type { ChatMessageListItem } from '../chat-runtime-types'
import { nextChatMessageId } from '../conversation-state'
import { conversationVoiceSink } from '../voice-link'

import type { CompanionBubbleProjection, MediaProjection, ProjectionShared, RowWriter } from './context'

/** 逐泡交付：按到达顺序插入气泡，重复到达按补丁处理，完成帧做空位对账。 */
export function createCompanionBubbleProjection(
  shared: ProjectionShared,
  rows: RowWriter,
  media: MediaProjection
): CompanionBubbleProjection {
  const { $chatMessageBodies, $chatMessageList, $lastAssistantStreaming } = shared.state.stores

  function insertCompanionBubbleRow(
    list: ChatMessageListItem[],
    messageId: string,
    index: number,
    bubble: CompanionBubble,
    extras?: { reasoning?: string; proactive?: boolean; timestamp?: number }
  ): string {
    const id = nextChatMessageId()

    list.splice(rows.companionBubbleInsertAt(list, messageId, index), 0, {
      id,
      role: 'assistant',
      backendMessageId: messageId,
      timestamp: extras?.timestamp ?? Date.now(),
      ...(extras?.proactive ? { subtype: 'status_proactive' } : {})
    })
    $chatMessageBodies.setKey(id, {
      text: '',
      ...rows.companionBubbleBody(bubble, messageId),
      replyIndex: index,
      streaming: false,
      toolName: null,
      ...(extras?.reasoning ? { reasoning: extras.reasoning } : {})
    })

    return id
  }

  // 已存在的气泡按补丁处理（与 message.voice 同语义）；返回是否命中。
  function patchCompanionBubble(messageId: string, index: number, bubble: CompanionBubble): boolean {
    for (const item of $chatMessageList.get()) {
      const body = $chatMessageBodies.get()[item.id]

      if (item.backendMessageId !== messageId || body?.replyIndex !== index) {
        continue
      }

      if (bubble.type === 'image' || bubble.type === 'video') {
        media.updateMediaBubble(messageId, bubble.media_id, bubble)
      } else if (bubble.type === 'link') {
        $chatMessageBodies.setKey(item.id, { ...body, ...rows.companionBubbleBody(bubble, messageId) })
      } else {
        media.updateVoiceBubble(messageId, index, bubble)
      }

      return true
    }

    return false
  }

  // 逐泡交付（message.bubble）：按到达顺序追加单个气泡，重复到达按补丁处理；首个气泡替换流式等待气泡。
  function appendCompanionBubble(messageId: string, index: number, bubble: CompanionBubble): void {
    if (patchCompanionBubble(messageId, index, bubble)) {
      return
    }

    const list = $chatMessageList.get()
    const tail = rows.pendingTailStart(list) - 1
    const last = list[tail]
    const streaming = last?.role === 'assistant' && $chatMessageBodies.get()[last.id]?.streaming
    const next = [...list]

    if (streaming && last) {
      next.splice(tail, 1)
      $chatMessageBodies.setKey(last.id, undefined)
    }

    const id = insertCompanionBubbleRow(next, messageId, index, bubble)

    if (!shared.inflight.value || shared.inflight.value.messageId !== messageId) {
      shared.inflight.value = { messageId, firstId: id }
    }

    $chatMessageList.set(next)
    $lastAssistantStreaming.set(false)
  }

  function finalizeCompanionReply(
    bubbles: CompanionBubble[],
    messageId: string,
    reasoning?: string,
    proactive = false,
    timestamp?: number
  ): string[] {
    if (shared.inflight.value?.messageId === messageId) {
      shared.inflight.value = null
    }

    const list = $chatMessageList.get()
    const newVoiceIds: string[] = []

    if (list.some(item => item.backendMessageId === messageId)) {
      const tail = rows.pendingTailStart(list) - 1
      const placeholder = list[tail]

      if (!proactive && placeholder?.role === 'assistant' && $chatMessageBodies.get()[placeholder.id]?.streaming) {
        $chatMessageBodies.setKey(placeholder.id, undefined)
        $chatMessageList.set([...list.slice(0, tail), ...list.slice(tail + 1)])
        $lastAssistantStreaming.set(false)
      }

      // 已逐泡交付的气泡按补丁对账；丢帧缺失的下标按 replyIndex 空位补建（PROTOCOL「完整气泡对账」）。
      bubbles.forEach((bubble, index) => {
        if (patchCompanionBubble(messageId, index, bubble)) {
          return
        }

        const next = [...$chatMessageList.get()]
        const id = insertCompanionBubbleRow(next, messageId, index, bubble, { proactive, timestamp })
        $chatMessageList.set(next)

        if (bubble.type === 'voice' && bubble.audio) {
          newVoiceIds.push(id)
        }
      })

      // 逐泡交付先建气泡、reasoning 随完成帧到达：挂到首个气泡，与整体交付一致。
      if (reasoning) {
        const first = $chatMessageList.get().find(item => {
          const body = $chatMessageBodies.get()[item.id]

          return item.backendMessageId === messageId && body?.replyIndex === 0
        })

        const body = first ? $chatMessageBodies.get()[first.id] : undefined

        if (first && body && !body.reasoning) {
          $chatMessageBodies.setKey(first.id, { ...body, reasoning })
        }
      }

      return newVoiceIds
    }

    const tail = rows.pendingTailStart(list) - 1
    const last = list[tail]
    const placeholder = !proactive && last?.role === 'assistant' && $chatMessageBodies.get()[last.id]?.streaming
    const next = [...list]

    if (placeholder && last) {
      next.splice(tail, 1)
      $chatMessageBodies.setKey(last.id, undefined)
    }

    bubbles.forEach((bubble, index) => {
      const id = insertCompanionBubbleRow(next, messageId, index, bubble, {
        proactive,
        timestamp,
        reasoning: index === 0 ? reasoning : undefined
      })

      if (bubble.type === 'voice' && bubble.audio) {
        newVoiceIds.push(id)
      }
    })

    $chatMessageList.set(next)

    if (!proactive) {
      $lastAssistantStreaming.set(false)
    }

    return newVoiceIds
  }

  // 实时交付可命中已由快照投影的气泡；仅消费本帧已就绪的语音。
  const enqueueCompanionVoices: CompanionBubbleProjection['enqueueCompanionVoices'] = (
    messageId,
    bubbles,
    { firstIndex = 0, receivedAt } = {}
  ) => {
    if (!bubbles.some(bubble => bubble.type === 'voice' && bubble.audio)) {
      return
    }

    const bodies = $chatMessageBodies.get()
    const voiceIds: string[] = []

    for (const item of $chatMessageList.get()) {
      const body = bodies[item.id]

      if (item.backendMessageId !== messageId || !body?.replyAudio || body.replyIndex === undefined) {
        continue
      }

      const delivered = bubbles[body.replyIndex - firstIndex]

      if (delivered?.type === 'voice' && delivered.audio) {
        voiceIds.push(item.id)
      }
    }

    if (voiceIds.length) {
      conversationVoiceSink().enqueue(voiceIds, receivedAt)
    }
  }

  return { appendCompanionBubble, enqueueCompanionVoices, finalizeCompanionReply }
}
