import type { CompanionBubble } from '@protocol'

import type { ChatMessageBody, ChatMessageListItem } from '../chat-runtime-types'
import { nextChatMessageId } from '../conversation-state'

import type { ProjectionShared } from './context'

/** 行与 body 的写入原语：先写 body 再入列，保证列表订阅者取 body 时已存在。 */
export function createRowWriter(shared: ProjectionShared) {
  const { $chatMessageBodies, $chatMessageList } = shared.state.stores

  const mediaUpdateKey = (messageId: string, mediaId: string): string => `${messageId}:${mediaId}`

  function companionBubbleBody(bubble: CompanionBubble, messageId: string): ChatMessageBody {
    switch (bubble.type) {
      case 'text':
        return { text: bubble.text, replyType: bubble.type }

      case 'voice':
        return { text: bubble.text, replyType: bubble.type, replyAudio: bubble.audio }

      case 'link':
        return { text: `${bubble.title}\n${bubble.url}`, replyType: bubble.type, replyLink: bubble }
    }

    const key = mediaUpdateKey(messageId, bubble.media_id)
    const current = shared.mediaUpdates.get(key)

    // 完成帧或历史可能落后于异步媒体交付，较新修订也可能修复原先失败的结果。
    let media =
      current &&
      (current.media_revision > bubble.media_revision ||
        (current.media_revision === bubble.media_revision &&
          current.status !== 'pending' &&
          bubble.status === 'pending'))
        ? current
        : bubble

    if (media.status === 'pending' && shared.videoQueueUpdates.has(media.media_id)) {
      media = { ...media, video_queue: shared.videoQueueUpdates.get(media.media_id) ?? null }
    }

    if (media.status !== 'pending') {
      shared.mediaUpdates.set(key, media)
      shared.videoQueueUpdates.delete(media.media_id)
    }

    return {
      text: '',
      replyType: media.type,
      replyMedia: media,
      media:
        media.status === 'ready' && media.url && !media.followup ? [{ type: media.type, url: media.url }] : undefined
    }
  }

  function pendingTailStart(list: ChatMessageListItem[]): number {
    let index = list.length

    while (index > 0) {
      const row = list[index - 1]

      if (row.role !== 'user' || row.backendMessageId || shared.state.submission.submittedBubbleIds.has(row.id)) {
        break
      }

      index--
    }

    return index
  }

  function activeReplyInsertIndex(list: ChatMessageListItem[], tail = pendingTailStart(list)): number {
    const last = list[tail - 1]

    if (last?.role === 'assistant' && $chatMessageBodies.get()[last.id]?.streaming) {
      return tail - 1
    }

    const inflight = shared.inflight

    if (inflight) {
      const idx = list.findIndex(item => item.id === inflight.firstId)

      return idx >= 0 ? idx : tail
    }

    return tail
  }

  function appendMessage(item: Omit<ChatMessageListItem, 'id' | 'timestamp'>, body: ChatMessageBody): string {
    const id = nextChatMessageId()

    const content =
      item.role === 'assistant' && !item.subtype && shared.state.submission.activeRequestId
        ? { ...body, requestId: shared.state.submission.activeRequestId }
        : body

    const list = $chatMessageList.get()
    const next = { id, ...item, timestamp: Date.now() }

    // 尚未提交的用户行留在活动回复之后。后台交付不得拆开已有的回复组。
    const tail = item.role === 'assistant' ? pendingTailStart(list) : list.length
    const insertAt = item.subtype ? activeReplyInsertIndex(list, tail) : tail
    const items = list.slice()
    items.splice(insertAt, 0, next)
    $chatMessageBodies.patchRows(items, { [id]: content })

    return id
  }

  return { mediaUpdateKey, companionBubbleBody, appendMessage, pendingTailStart, activeReplyInsertIndex }
}

export type RowWriter = ReturnType<typeof createRowWriter>
