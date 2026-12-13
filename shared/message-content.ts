import type { ApiSchemas } from './api.generated'
import { isMessageQuote } from './chat-quote-data'
import { isJsonValue } from './errors'
import { isRecord } from './is-record'
import { type ChatAttachment, type CompanionBubble, isCompanionLink, type SessionMessage } from './protocol'
import { compareResourceIds, isResourceId } from './resource-id'
import { hasText, isCount, isDateTime, isNullableText, isTimestampMs, validList } from './validation'

type MessagePart = { type: 'text'; text: string } | ChatAttachment

// 缓存投影和网关覆盖判断共用此边界。覆盖判断按消息 ID 二分，乱序或重复都不能作为基线。
export function validHistoryMessages(messages: unknown): messages is SessionMessage[] {
  if (!Array.isArray(messages)) {
    return false
  }
  let previous = ''
  let checked: Set<string> | undefined
  for (const row of messages) {
    if (!isRecord(row) || !isResourceId(row.id) || compareResourceIds(previous, row.id) >= 0) {
      return false
    }
    if (
      (row.role !== 'user' && row.role !== 'assistant' && row.role !== 'system' && row.role !== 'tool') ||
      !isNullableText(row.content) ||
      !isTimestampMs(row.timestamp) ||
      typeof row.subtype !== 'string' ||
      typeof row.can_replace_reply !== 'boolean' ||
      (row.reply_to !== null && !isMessageQuote(row.reply_to)) ||
      (row.inbox_position !== null &&
        (!isResourceId(row.inbox_position) || compareResourceIds(row.inbox_position, row.id) < 0)) ||
      !isNullableText(row.reasoning) ||
      typeof row.tool_name !== 'string' ||
      !isNullableText(row.tool_call_id) ||
      (row.tool_calls !== null && !isJsonValue(row.tool_calls)) ||
      !validList(row.media, validMediaItem)
    ) {
      return false
    }
    previous = row.id
    if (row.content_type === 'companion_reply') {
      if (row.role !== 'assistant' || !validList(row.bubbles, validReplyBubble) || !row.bubbles.length) {
        return false
      }
      continue
    }
    if (
      (row.content_type !== 'text' && row.content_type !== 'multimodal_v1') ||
      row.bubbles !== undefined ||
      (row.call_duration_ms !== null && !isCount(row.call_duration_ms))
    ) {
      return false
    }
    // 工具的多模态输出有独立结构，只有用户消息遵循附件契约。
    if (row.content_type === 'multimodal_v1' && row.role === 'user') {
      if (!row.content) {
        return false
      }
      if (!checked?.has(row.content)) {
        if (!multimodalParts(row.content)) {
          return false
        }
        checked ??= new Set()
        checked.add(row.content)
      }
    }
  }
  return true
}

export function validSessionInfo(value: unknown): value is ApiSchemas['SessionRuntimeInfo'] {
  if (!isRecord(value) || !isRecord(value.settings)) {
    return false
  }
  const settings = value.settings
  return (
    (value.kind === 'special' || value.kind === 'standard') &&
    typeof value.system_preset_id === 'string' &&
    typeof value.is_automation === 'boolean' &&
    typeof value.running === 'boolean' &&
    typeof value.provider === 'string' &&
    (value.model === null || typeof value.model === 'string') &&
    (value.context_window === null || isCount(value.context_window)) &&
    (settings.temperature === undefined || Number.isFinite(settings.temperature)) &&
    (settings.context_compression_threshold === undefined || Number.isFinite(settings.context_compression_threshold)) &&
    (settings.reasoning_effort === undefined || typeof settings.reasoning_effort === 'string') &&
    (settings.enable_context_compression === undefined || typeof settings.enable_context_compression === 'boolean')
  )
}

export function validCompression(value: ApiSchemas['SessionCompressionResult'], sessionId: string): boolean {
  return (
    value?.session_id === sessionId &&
    isCount(value.usage?.total_tokens) &&
    isCount(value.usage?.context_window) &&
    (value.compressed === true
      ? isCount(value.replaced_count) && validHistoryMessages(value.messages)
      : value.compressed === false &&
        value.messages === null &&
        (value.reason === null || typeof value.reason === 'string'))
  )
}

export function validCommand(value: ApiSchemas['CommandDispatchResult'], sessionId: string): boolean {
  if (!isResourceId(sessionId) || typeof value?.command !== 'string' || !value.command) {
    return false
  }
  const result = value.result
  if (typeof result?.message !== 'string' || typeof result.hydrate !== 'boolean') {
    return false
  }
  if (result.status === 'error') {
    return !result.hydrate
  }
  if (result.status !== 'ok') {
    return false
  }
  const p = result.payload
  if (p !== null && !isRecord(p)) {
    return false
  }
  if (value.command === 'clear') {
    return (
      result.hydrate &&
      !!p &&
      'cleared_count' in p &&
      p.session_id === sessionId &&
      isCount(p.cleared_count) &&
      validHistoryMessages(p.messages)
    )
  }
  if (value.command === 'compress') {
    return !!p && 'compressed' in p && result.hydrate === p.compressed && validCompression(p, sessionId)
  }
  return !result.hydrate
}

export function validUndoAnchor(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.text === 'string' &&
    (value.reply_to === null || isMessageQuote(value.reply_to)) &&
    validList(
      value.attachments,
      item =>
        isRecord(item) &&
        item.type === 'image' &&
        typeof item.url === 'string' &&
        /^(?:data:image\/|https?:\/\/)/.test(item.url)
    )
  )
}

export function validVideoQueue(value: unknown): boolean {
  return (
    value === null ||
    (isRecord(value) &&
      (value.state === 'waiting' || value.state === 'rate_limited' || value.state === 'blocked') &&
      (value.next_retry_at === null || isDateTime(value.next_retry_at)))
  )
}

export function validMediaItem(item: unknown): boolean {
  return (
    isRecord(item) &&
    (item.type === 'audio' || item.type === 'image' || item.type === 'video') &&
    hasText(item.url) &&
    (item.audio_url === null || hasText(item.audio_url)) &&
    (item.duration === null ||
      (typeof item.duration === 'number' && Number.isFinite(item.duration) && item.duration >= 0)) &&
    isNullableText(item.transcript)
  )
}

export function validReplyBubble(bubble: unknown): bubble is CompanionBubble {
  if (!isRecord(bubble)) {
    return false
  }
  switch (bubble.type) {
    case 'text':
      return hasText(bubble.text)
    case 'voice': {
      const { audio } = bubble
      return (
        hasText(bubble.text) &&
        (audio === null ||
          (isRecord(audio) &&
            hasText(audio.url) &&
            typeof audio.duration === 'number' &&
            audio.duration > 0 &&
            Number.isFinite(audio.duration)))
      )
    }
    case 'image':
    case 'video':
      return (
        hasText(bubble.media_id) &&
        isCount(bubble.media_revision) &&
        (bubble.job_id === null || isResourceId(bubble.job_id)) &&
        typeof bubble.followup === 'boolean' &&
        isNullableText(bubble.error) &&
        (bubble.error_code === null ||
          (bubble.type === 'video' && bubble.status === 'failed' && bubble.error_code === 'submission_unconfirmed')) &&
        validVideoQueue(bubble.video_queue) &&
        (bubble.status === 'ready'
          ? hasText(bubble.url)
          : bubble.url === null &&
            (bubble.status === 'pending' || bubble.status === 'failed' || bubble.status === 'result_unknown'))
      )
    case 'link':
      return isCompanionLink(bubble)
    default:
      return false
  }
}

// 保留被清理的附件占用的位置，避免引用指向另一张图。
export function multimodalParts(content: string): MessagePart[] | null {
  let decoded: unknown
  try {
    decoded = JSON.parse(content)
  } catch {
    return null
  }
  if (!Array.isArray(decoded) || !decoded.length) {
    return null
  }
  const parts: MessagePart[] = []
  const offset = decoded[0]?.type === 'input_text' ? 1 : 0
  for (const [index, part] of decoded.entries()) {
    if (!isRecord(part)) {
      return null
    }
    if (part.type === 'input_text' && typeof part.text === 'string') {
      parts.push({ type: 'text', text: part.text })
    } else if (part.type === 'input_image' && typeof part.image_url === 'string' && part.image_url.trim()) {
      parts.push({ type: 'image', sourceIndex: index - offset, url: part.image_url })
    } else if (part.type === 'input_video' && typeof part.video_url === 'string' && part.video_url.trim()) {
      parts.push({ type: 'video', sourceIndex: index - offset, url: part.video_url })
    } else if (
      part.type === 'input_audio' &&
      typeof part.audio_url === 'string' &&
      part.audio_url.trim() &&
      (part.duration == null ||
        (typeof part.duration === 'number' && Number.isFinite(part.duration) && part.duration >= 0)) &&
      (part.transcript == null || typeof part.transcript === 'string')
    ) {
      parts.push({
        type: 'audio',
        sourceIndex: index - offset,
        url: part.audio_url,
        ...(typeof part.duration === 'number' ? { duration: part.duration } : {}),
        ...(typeof part.transcript === 'string' ? { transcript: part.transcript } : {})
      })
    } else {
      return null
    }
  }
  return parts
}
