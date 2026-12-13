import { deepEqual } from '@/shared/lib/deep-equal'
import type { CompanionBubble, SessionMessage } from '@protocol'

import { isResourceId } from '../../../../shared/resource-id'

import { extractMessageContent, splitUserText } from './chat-message-rules'
import type {
  ChatMessageBody,
  ChatMessageListItem,
  ConversationHistorySync,
  ReasoningSource
} from './chat-runtime-types'

export const historyRowMessageId = (row: ChatMessageListItem): string | undefined =>
  row.backendMessageId ?? row.reasoningSources?.at(-1)?.id

// 投影只消费历史与规则；调用方选择会话拆泡策略、ID 分配和已收到的媒体终态。
export function projectSessionMessages(
  messages: SessionMessage[],
  {
    splitUserBubbles,
    previous,
    prefix,
    previousBodies,
    nextMessageId,
    projectBubble
  }: {
    splitUserBubbles: boolean
    previous: ChatMessageListItem[]
    prefix?: ReasoningSource[]
    previousBodies: Readonly<Record<string, ChatMessageBody>>
    nextMessageId: () => string
    projectBubble: (bubble: CompanionBubble, messageId: string) => ChatMessageBody
  }
) {
  const items: ChatMessageListItem[] = []
  const bodies: Record<string, ChatMessageBody> = {}

  // 段落和气泡数可以变化。按旧消息分组前进，只有消息错位时才需要索引。
  let cursor = 0
  let starts: Map<string, number> | undefined

  function previousStart(id: string): number {
    if (cursor === previous.length) {
      return -1
    }

    if (previous[cursor].backendMessageId === id) {
      const start = cursor++

      while (previous[cursor]?.backendMessageId === id) {
        cursor++
      }

      return start
    }

    if (!starts) {
      starts = new Map()

      for (let i = previous.length - 1; i >= cursor; i--) {
        const key = previous[i].backendMessageId

        if (key) {
          starts.set(key, i)
        }
      }
    }

    return starts.get(id) ?? -1
  }

  let totalChars = 0
  // 同一批次里重复提交的多模态输入可能含整张内嵌图片，只解析并保留一份。
  const attachmentsByContent = new Map<string, ReturnType<typeof extractMessageContent>>()
  let pendingReasoning = prefix ?? []

  const takeReasoning = (current?: string) => {
    const text = current?.trim() ? current : undefined

    if (!pendingReasoning.length) {
      return text ? { text, sources: undefined } : undefined
    }

    const sources = pendingReasoning
    pendingReasoning = []
    const parts = sources.map(item => item.text)

    if (text) {
      parts.push(text)
    }

    return { text: parts.join('\n\n'), sources }
  }

  const flushPendingReasoning = (timestamp?: number): void => {
    const reasoning = takeReasoning()

    if (!reasoning?.text) {
      return
    }

    const id = nextMessageId()
    items.push({ id, role: 'assistant', timestamp, reasoningSources: reasoning.sources })
    bodies[id] = { text: '', reasoning: reasoning.text, streaming: false, toolName: null }
  }

  for (const m of messages) {
    if (m.role === 'tool') {
      continue
    }

    const companionBubbles = m.role === 'assistant' && m.content_type === 'companion_reply' ? m.bubbles : undefined

    const input = m.role === 'user' && m.content_type === 'multimodal_v1' ? m.content : null
    const content = (input && attachmentsByContent.get(input)) || extractMessageContent(m)

    if (input) {
      attachmentsByContent.set(input, content)
    }

    const { text: textContent, attachments } = content

    const reasoningContent = typeof m.reasoning === 'string' ? m.reasoning : ''

    // 无正文无媒体的助手行（工具中间帧）不单独占气泡，推理并到下一可见助手行。
    if (m.role === 'assistant' && !companionBubbles?.length && !textContent.trim() && !m.media?.length) {
      if (reasoningContent.trim()) {
        pendingReasoning.push({ id: m.id, text: reasoningContent })
      }

      continue
    }

    if (m.role === 'user') {
      flushPendingReasoning(m.timestamp)
    }

    totalChars +=
      m.content_type === 'companion_reply' && typeof m.content === 'string' ? m.content.length : textContent.length

    // 陪伴用户行按空行拆分（与实时呈现对齐），专业对话整段阅读不拆。
    const canSplit = !m.subtype && m.role === 'user' && splitUserBubbles
    // 后台视频送达的 system 行正文是给模型的任务记录，与实时送达一致只显示媒体卡。
    const fromSystem = m.role === 'system' || undefined
    const hideText = fromSystem && m.subtype === 'status_media'

    const segments = canSplit ? splitUserText(textContent) : null
    const size = companionBubbles?.length ?? (segments?.length || 1)
    const role = m.role === 'user' ? 'user' : 'assistant'
    const backendMessageId = isResourceId(m.id) ? m.id : undefined
    const start = backendMessageId ? previousStart(backendMessageId) : -1
    const subtype = m.subtype || undefined
    const inboxPosition = m.inbox_position ?? undefined

    for (let index = 0; index < size; index++) {
      const bubble = companionBubbles?.[index]
      const segment = segments ? (segments[index] ?? '') : hideText ? '' : textContent
      const reasoning = m.role === 'assistant' && index === 0 ? takeReasoning(reasoningContent) : undefined
      const old = start < 0 ? undefined : previous[start + index]
      const replyIndex = bubble ? index : undefined

      const sameRow =
        old &&
        old.backendMessageId === backendMessageId &&
        old.timestamp === m.timestamp &&
        old.role === role &&
        old.subtype === subtype &&
        old.inboxPosition === inboxPosition &&
        old.fromSystem === fromSystem &&
        deepEqual(old.reasoningSources, reasoning?.sources) &&
        previousBodies[old.id]?.replyIndex === replyIndex

      const row: ChatMessageListItem = sameRow
        ? old
        : {
            id: nextMessageId(),
            role,
            fromSystem,
            subtype,
            backendMessageId,
            reasoningSources: reasoning?.sources,
            inboxPosition,
            timestamp: m.timestamp
          }

      items.push(row)

      // 拆泡时附件只挂首段，回复操作只挂末段。
      const body: ChatMessageBody = bubble ? projectBubble(bubble, m.id) : { text: segment }
      body.streaming = false

      if (bubble) {
        body.replyIndex = index
      } else if (index === size - 1 && m.media?.length) {
        body.media = m.media
      }

      if (role === 'user') {
        body.editableText = textContent
        body.paragraphIndex = canSplit && segment ? index : undefined

        if (index === 0 && attachments) {
          body.attachments = attachments
        }
      }

      if (m.reply_to) {
        body.replyTo = m.reply_to
      }

      if (m.content_type === 'text' && m.call_duration_ms != null) {
        body.callDurationMs = m.call_duration_ms
      }

      if (m.can_replace_reply && index === size - 1) {
        body.canReplaceReply = true
      }

      if (reasoning?.text) {
        body.reasoning = reasoning.text
      }

      if (m.tool_name) {
        body.toolName = m.tool_name
        body.tools = [m.tool_name]
      }

      const original = sameRow && previousBodies[row.id]
      bodies[row.id] = original && deepEqual(original, body) ? original : body
    }
  }

  flushPendingReasoning()

  return { items, bodies, totalChars }
}

export function preserveLiveHistoryRows(
  list: ChatMessageListItem[],
  bodies: Record<string, ChatMessageBody>,
  snapshot: ConversationHistorySync | undefined,
  playingId: string | null,
  revision: number
) {
  const changed = (snapshot?.revision ?? 0) !== revision

  const original =
    changed && snapshot && snapshot.messages !== list
      ? new Map(snapshot.messages.map(item => [item.id, item]))
      : undefined

  const liveList = []
  const liveIds = new Set<string>()

  for (const item of list) {
    if (
      item.id === playingId ||
      bodies[item.id]?.streaming ||
      historyRowMessageId(item) === undefined ||
      (item.backendMessageId !== undefined &&
        changed &&
        ((snapshot?.messages !== list && original?.get(item.id) !== item) ||
          snapshot?.bodies[item.id] !== bodies[item.id]))
    ) {
      liveList.push(item)

      if (item.backendMessageId !== undefined) {
        liveIds.add(item.backendMessageId)
      }
    }
  }

  // 拆泡属于同一后端消息，保留任一行时须保留其完整气泡组。
  if (liveIds.size === 0) {
    return { changed, liveList }
  }

  const preservedIds = new Set(liveList.map(item => item.id))

  return {
    changed,
    liveList: list.filter(
      item => preservedIds.has(item.id) || (item.backendMessageId !== undefined && liveIds.has(item.backendMessageId))
    )
  }
}

export function mergeLiveHistoryRows(
  history: ReturnType<typeof projectSessionMessages>,
  liveList: ChatMessageListItem[],
  liveBodies: Record<string, ChatMessageBody>
): ReturnType<typeof projectSessionMessages> {
  const liveGroups = new Map<string, ChatMessageListItem[]>()

  for (const item of liveList) {
    if (item.backendMessageId !== undefined) {
      const group = liveGroups.get(item.backendMessageId) ?? []
      group.push(item)
      liveGroups.set(item.backendMessageId, group)
    }
  }

  if (!liveGroups.size) {
    for (const row of liveList) {
      history.items.push(row)
      history.bodies[row.id] = liveBodies[row.id]
    }

    return history
  }

  const savedReplyGroups = new Map<string, Map<number, ChatMessageListItem>>()

  for (const item of history.items) {
    const messageId = item.backendMessageId
    const index = history.bodies[item.id].replyIndex

    if (messageId && liveGroups.has(messageId) && index !== undefined) {
      const group = savedReplyGroups.get(messageId) ?? new Map<number, ChatMessageListItem>()
      group.set(index, item)
      savedReplyGroups.set(messageId, group)
    }
  }

  const replaced = new Set<string>()
  const items: ChatMessageListItem[] = []
  const bodies: Record<string, ChatMessageBody> = {}

  for (const item of history.items) {
    const messageId = item.backendMessageId
    const group = messageId && liveGroups.get(messageId)

    if (!messageId || !group) {
      items.push(item)
      bodies[item.id] = history.bodies[item.id]

      continue
    }

    if (replaced.has(messageId)) {
      continue
    }

    replaced.add(messageId)
    const reply = savedReplyGroups.get(messageId)

    if (!reply) {
      for (const live of group) {
        items.push(live)
        bodies[live.id] = liveBodies[live.id]
      }

      continue
    }

    // 快照补齐持久回复的气泡，已交付的行沿用原 ID，避免打断正在播放的语音。
    for (const live of group) {
      const body = liveBodies[live.id]
      const index = body.replyIndex

      if (index === undefined) {
        continue
      }

      const saved = reply.get(index)

      if (!saved) {
        reply.set(index, live)

        continue
      }

      if (saved !== live) {
        reply.set(index, { ...saved, id: live.id, timestamp: saved.timestamp ?? live.timestamp })
      }

      const projected = history.bodies[saved.id]

      if (projected !== body) {
        const next = { ...projected }

        if (next.reasoning == null && body.reasoning) {
          next.reasoning = body.reasoning
        }

        if (next.replyType === 'voice' && body.replyType === 'voice' && !next.replyAudio && body.replyAudio) {
          next.replyAudio = body.replyAudio
        }

        bodies[live.id] = deepEqual(next, body) ? body : next
      }
    }

    for (const [, row] of [...reply].sort(([left], [right]) => left - right)) {
      items.push(row)
      bodies[row.id] ??= liveBodies[row.id] ?? history.bodies[row.id]
    }
  }

  for (const row of liveList) {
    if (row.backendMessageId && replaced.has(row.backendMessageId)) {
      continue
    }

    items.push(row)
    bodies[row.id] = liveBodies[row.id]
  }

  return { ...history, items, bodies }
}
