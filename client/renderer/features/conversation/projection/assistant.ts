import type { ChatMediaItem } from '@protocol'

import { isResourceId } from '../../../../../shared/resource-id'
import type { ChatMessageBody } from '../chat-runtime-types'

import type {
  AssistantProjection,
  AssistantSnapshot,
  ProjectionShared,
  RowWriter,
  UserMessageProjection
} from './context'

/** 助手回复投影：流式增量、工具状态、完成帧收尾与回复消息绑定。 */
export function createAssistantProjection(
  shared: ProjectionShared,
  rows: RowWriter,
  users: UserMessageProjection
): AssistantProjection {
  const { $chatMessageBodies, $chatMessageList, $chatStreamingTick, $lastAssistantStreaming, $turnHadBubbleBreak } =
    shared.state.stores

  function lastAssistantMessage(): AssistantSnapshot | null {
    const list = $chatMessageList.get()
    const index = rows.pendingTailStart(list) - 1
    const item = list[index]
    const body = item?.role === 'assistant' ? $chatMessageBodies.get()[item.id] : undefined

    return item && body ? { list, index, item, body } : null
  }

  function patchLastAssistant(patch: (body: ChatMessageBody) => ChatMessageBody): void {
    const last = ensureAssistantMessage()

    if (!last) {
      return
    }

    const body = patch(last.body)

    if (last.item.backendMessageId === undefined) {
      // 无后端 ID 的流式行始终可见，也不会影响同一后端消息的媒体摘要。
      $chatMessageBodies.setStreamedBody(last.item.id, body)
    } else {
      $chatMessageBodies.setKey(last.item.id, body)
    }

    $chatStreamingTick.set($chatStreamingTick.get() + 1)
  }

  function bindTrailingAssistantMessageId(messageId: string): void {
    // bubble.break 会拆出多段助手气泡，但 DB 只有一行；同一 id 挂到上次用户之后所有未绑定的普通助手行。
    if (!isResourceId(messageId)) {
      return
    }

    const list = $chatMessageList.get()
    const end = rows.pendingTailStart(list)
    let lastUserIndex = end - 1

    while (lastUserIndex >= 0 && list[lastUserIndex].role !== 'user') {
      lastUserIndex--
    }

    const next = list.slice()
    const boundIds = new Set<string>()

    for (let i = lastUserIndex + 1; i < end; i++) {
      const item = next[i]

      // 压缩卡片等 subtype 行不是终端助手气泡，不能挂上同一条 message_id。
      if (item.role === 'assistant' && item.backendMessageId === undefined && !item.subtype) {
        next[i] = { ...item, backendMessageId: messageId }
        boundIds.add(item.id)
      }
    }

    if (boundIds.size > 0) {
      users.reconcilePersistedMessages(next, boundIds)
    }
  }

  /** 追加一行本地状态行（如 `status_command_result`、`compress_summary`），渲染层按 subtype 显示为居中 pill 或摘要卡片。 */
  function pushStatusPill(subtype: string, text: string, backendMessageId?: string): void {
    if (
      backendMessageId !== undefined &&
      $chatMessageList.get().some(item => item.backendMessageId === backendMessageId)
    ) {
      return
    }

    rows.appendMessage({ role: 'assistant', subtype, backendMessageId }, { text, streaming: false, toolName: null })
  }

  function setTurnHadBubbleBreak(value: boolean): void {
    $turnHadBubbleBreak.set(value)
  }

  function beginAssistantMessage(): void {
    shared.inflight.value = null
    const last = lastAssistantMessage()

    if (last?.body.error && last.body.retryMessageId) {
      $chatMessageBodies.setKey(last.item.id, {
        text: '',
        streaming: true,
        toolName: null,
        requestId: shared.state.submission.activeRequestId ?? undefined
      })
      $lastAssistantStreaming.set(true)

      return
    }

    if (last?.body.streaming) {
      const { body } = last

      if (!body.text.trim() && !body.toolName && !body.error && !body.cancelled) {
        return
      }

      finalizeAssistantMessage()
    }

    rows.appendMessage(
      { role: 'assistant' },
      { text: '', streaming: true, toolName: null, requestId: shared.state.submission.activeRequestId ?? undefined }
    )
    $lastAssistantStreaming.set(true)
  }

  function ensureAssistantMessage(): AssistantSnapshot | null {
    const last = lastAssistantMessage()

    if (last?.body.streaming) {
      return last
    }

    beginAssistantMessage()

    return lastAssistantMessage()
  }

  function appendAssistantDelta(text: string): void {
    // 前导空行在首段非空内容前处理，后续增量只追加本段。
    patchLastAssistant(body => ({ ...body, text: body.text ? body.text + text : text.trimStart() }))
  }

  function appendAssistantReasoningDelta(text: string): void {
    patchLastAssistant(body => ({
      ...body,
      reasoning: body.reasoning ? body.reasoning + text : text.trimStart()
    }))
  }

  function setAssistantTool(name: string | null): void {
    const last = ensureAssistantMessage()

    if (!last) {
      return
    }

    const { body, item } = last
    const tools = name && name !== body.tools?.at(-1) ? [...(body.tools ?? []), name] : body.tools

    $chatMessageBodies.setKey(item.id, { ...body, toolName: name, tools })
  }

  function finalizeAssistantMessage(text?: string, media?: ChatMediaItem[], reasoning?: string): void {
    const last = lastAssistantMessage()

    if (!last) {
      return
    }

    const { list, index, item, body } = last

    const rawStr = typeof text === 'string' ? text : body.text
    const finalStr = rawStr.trim()
    const finalMedia = media ?? body.media

    const finalReasoning =
      (typeof reasoning === 'string' && reasoning.trim() ? reasoning : body.reasoning)?.trim() || undefined

    const isEmpty =
      !finalStr &&
      !finalReasoning &&
      !body.toolName &&
      !body.error &&
      !body.cancelled &&
      !body.attachments?.length &&
      !finalMedia?.length

    if (isEmpty) {
      $chatMessageList.set([...list.slice(0, index), ...list.slice(index + 1)])
      $chatMessageBodies.setKey(item.id, undefined)
      $lastAssistantStreaming.set(false)

      return
    }

    $chatMessageBodies.setKey(item.id, {
      ...body,
      text: finalStr,
      reasoning: finalReasoning,
      media: finalMedia,
      streaming: false,
      toolName: null
    })
    $lastAssistantStreaming.set(false)
  }

  return {
    lastAssistantMessage,
    ensureAssistantMessage,
    beginAssistantMessage,
    appendAssistantDelta,
    appendAssistantReasoningDelta,
    setAssistantTool,
    finalizeAssistantMessage,
    bindTrailingAssistantMessageId,
    pushStatusPill,
    setTurnHadBubbleBreak
  }
}
