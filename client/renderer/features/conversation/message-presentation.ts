import { computed, type ReadableAtom } from 'nanostores'

import { companionMediaSummary } from '../../../../shared/chat-quotes'

import type { ChatMessageBodies } from './chat-message-bodies'
import type { ChatMessageBody, ChatMessageListItem } from './chat-runtime-types'

export type ConversationVariant = 'companion' | 'assistant'
export const SYSTEM_PILL_SUBTYPES = new Set(['status_cleared', 'status_command_result', 'status_media_failed'])

export function isMessageGroupRow(item: ChatMessageListItem): boolean {
  return (
    item.subtype !== 'compress_summary' &&
    item.subtype !== 'status_media' &&
    item.subtype !== 'realtime_call' &&
    !SYSTEM_PILL_SUBTYPES.has(item.subtype ?? '')
  )
}

export function isMessageVisible(
  item: ChatMessageListItem,
  body: ChatMessageBody | undefined,
  variant: ConversationVariant
): boolean {
  if (!body) {
    return false
  }

  if (
    variant === 'companion' &&
    (item.subtype === 'compress_summary' || (body.replyMedia?.followup && body.replyMedia.status === 'ready'))
  ) {
    return false
  }

  if (!isMessageGroupRow(item) || item.role === 'user') {
    return true
  }

  const text = body.text.trim()
  const tools = body.tools?.length || body.toolName
  const toolOnly = tools && !text && !body.error && !body.cancelled

  if (variant === 'companion' && toolOnly && !body.streaming) {
    return false
  }

  return Boolean(
    text ||
    body.streaming ||
    body.attachments?.length ||
    body.media?.length ||
    body.replyMedia ||
    body.replyLink ||
    body.error ||
    body.cancelled ||
    (variant === 'assistant' && body.reasoning?.trim())
  )
}

export function visibleMessageRows(
  list: ChatMessageListItem[],
  bodies: Readonly<Record<string, ChatMessageBody>>,
  variant: ConversationVariant
): ChatMessageListItem[] {
  const groups = new Map<string, ChatMessageListItem[]>()
  const candidates = new Set<string>()
  const visible = []

  for (const item of list) {
    const body = bodies[item.id]

    if (variant === 'companion' && body?.replyMedia && body.replyMedia.status !== 'ready') {
      if (item.backendMessageId && item.role === 'assistant') {
        if (!groups.has(item.backendMessageId)) {
          groups.set(item.backendMessageId, [])
        }

        candidates.add(item.id)
        visible.push(item)
      }
    } else if (isMessageVisible(item, body, variant)) {
      visible.push(item)
    }
  }

  if (groups.size === 0) {
    return visible
  }

  for (const item of list) {
    if (item.backendMessageId && item.role === 'assistant') {
      groups.get(item.backendMessageId)?.push(item)
    }
  }

  for (const group of groups.values()) {
    const media = group.map(item => bodies[item.id]?.replyMedia)

    const visibleContent = group.some(item => Boolean(bodies[item.id]?.text || bodies[item.id]?.replyLink))
    const summary = companionMediaSummary(media, visibleContent)

    if (summary) {
      candidates.delete(group[summary.index].id)
    }
  }

  return visible.filter(item => !candidates.has(item.id))
}

// 仅可见行的身份或顺序变化才通知列表；token 和播放进度仍只刷新对应气泡。
export function createVisibleMessageList(
  $list: ReadableAtom<ChatMessageListItem[]>,
  bodies: ChatMessageBodies,
  variant: ConversationVariant
) {
  let previous: ChatMessageListItem[] = []

  return computed([$list, bodies.$structureRevision], list => {
    const next = visibleMessageRows(list, bodies.get(), variant)

    if (next.length !== previous.length || next.some((item, index) => item !== previous[index])) {
      previous = next
    }

    return previous
  })
}
