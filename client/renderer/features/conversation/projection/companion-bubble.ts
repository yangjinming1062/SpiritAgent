import { deepEqual } from '@/shared/lib/deep-equal'
import type { CompanionBubble } from '@protocol'

import { compareResourceIds } from '../../../../../shared/resource-id'
import type { ChatMessageBody, ChatMessageListItem } from '../chat-runtime-types'
import { nextChatMessageId } from '../conversation-state'
import { conversationVoiceSink } from '../voice-link'

import type { RowWriter } from './base'
import type { ProjectionShared } from './context'

export function createCompanionBubbleProjection(shared: ProjectionShared, rows: RowWriter) {
  const { $chatMessageBodies, $chatMessageList, $lastAssistantStreaming } = shared.state.stores

  // 实时帧和完成帧共享同一次按下标合并。保留已送达的 ID、音频和后续媒体，整组一次发布。
  function merge(
    messageId: string,
    bubbles: CompanionBubble[],
    {
      firstIndex,
      reasoning,
      proactive,
      timestamp
    }: { firstIndex?: number; reasoning?: string; proactive?: boolean; timestamp?: number }
  ) {
    const complete = firstIndex === undefined

    if (complete && shared.inflight?.messageId === messageId) {
      shared.inflight = null
    }

    const list = $chatMessageList.get()
    const bodies = $chatMessageBodies.get()
    const group = new Map<number, ChatMessageListItem>()
    const updated: Record<string, ChatMessageBody> = {}
    const voices: string[] = []
    let start = -1

    for (const [position, item] of list.entries()) {
      if (item.backendMessageId !== messageId) {
        continue
      }

      const index = bodies[item.id]?.replyIndex

      if (index === undefined) {
        continue
      }

      if (start < 0) {
        start = position
      }

      group.set(index, item)
    }

    const previousSize = group.size

    for (const [offset, bubble] of bubbles.entries()) {
      const index = (firstIndex ?? 0) + offset
      const existing = group.get(index)
      const id = existing?.id ?? nextChatMessageId()
      const previous = bodies[id]

      const next: ChatMessageBody = {
        ...(previous ?? { streaming: false, toolName: null }),
        replyIndex: index,
        ...rows.companionBubbleBody(bubble, messageId)
      }

      if (bubble.type === 'voice' && previous?.replyType === 'voice' && !bubble.audio) {
        next.replyAudio = previous.replyAudio
      }

      if (reasoning && !index && !next.reasoning) {
        next.reasoning = reasoning
      }

      if (previous && previous.replyType !== bubble.type) {
        if (bubble.type !== 'link') {
          delete next.replyLink
        }

        if (bubble.type !== 'voice') {
          delete next.replyAudio
        }

        if (bubble.type !== 'image' && bubble.type !== 'video') {
          delete next.replyMedia
          delete next.media
        }
      }

      if (!deepEqual(previous, next)) {
        updated[id] = next
      }

      if (!existing) {
        group.set(index, {
          id,
          role: 'assistant',
          backendMessageId: messageId,
          timestamp: timestamp ?? Date.now(),
          ...(proactive ? { subtype: 'status_proactive' } : {})
        })

        if (bubble.type === 'voice' && bubble.audio) {
          voices.push(id)
        }
      }
    }

    const inserted = group.size > previousSize
    const tail = rows.pendingTailStart(list)
    const last = list[tail - 1]

    const placeholder =
      !proactive && (complete || inserted) && last?.role === 'assistant' && bodies[last.id]?.streaming ? last : null

    if (!inserted && !placeholder && !Object.keys(updated).length) {
      return { inserted, voices }
    }

    let next = placeholder ? list.toSpliced(tail - 1, 1) : list

    if (inserted) {
      const ordered = [...group.entries()].sort(([a], [b]) => a - b).map(([, row]) => row)

      if (start < 0) {
        const later = next.findIndex(
          item => item.backendMessageId && compareResourceIds(item.backendMessageId, messageId) > 0
        )

        start = later < 0 ? rows.activeReplyInsertIndex(next) : later
      }

      if (!complete) {
        shared.inflight = { messageId, firstId: ordered[0].id }
      }

      const rest = next.slice(start)
      next = next
        .slice(0, start)
        .concat(
          ordered,
          previousSize
            ? rest.filter(row => row.backendMessageId !== messageId || bodies[row.id]?.replyIndex === undefined)
            : rest
        )
    }

    $chatMessageBodies.patchRows(
      next === list ? list.slice() : next,
      updated,
      placeholder ? new Set([placeholder.id]) : undefined
    )

    if (!proactive) {
      $lastAssistantStreaming.set(false)
    }

    return { inserted, voices }
  }

  function appendCompanionBubbles(messageId: string, firstIndex: number, bubbles: CompanionBubble[]): boolean {
    return merge(messageId, bubbles, { firstIndex }).inserted
  }

  function finalizeCompanionReply(
    bubbles: CompanionBubble[],
    messageId: string,
    reasoning?: string,
    proactive = false,
    timestamp?: number
  ): string[] {
    return merge(messageId, bubbles, { reasoning, proactive, timestamp }).voices
  }

  function enqueueCompanionVoices(
    messageId: string,
    bubbles: CompanionBubble[],
    { firstIndex = 0, receivedAt }: { firstIndex?: number; receivedAt?: number | null } = {}
  ): void {
    if (!bubbles.some(bubble => bubble.type === 'voice' && bubble.audio)) {
      return
    }

    const voiceIds: string[] = []

    for (const item of $chatMessageList.get()) {
      if (item.backendMessageId !== messageId) {
        continue
      }

      const body = $chatMessageBodies.read(item.id)

      if (!body?.replyAudio || body.replyIndex === undefined) {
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

  return { appendCompanionBubbles, enqueueCompanionVoices, finalizeCompanionReply }
}
