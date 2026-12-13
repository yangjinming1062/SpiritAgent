import { isRecord } from './is-record'
import type { MessageQuote } from './protocol'
import { isResourceId } from './resource-id'
import { isCount, isTimestampMs } from './validation'

export function isMessageQuote(value: unknown): value is MessageQuote {
  if (!isRecord(value) || !isRecord(value.target)) {
    return false
  }
  const { target, author, kind, excerpt, image_url: image, timestamp } = value
  return (
    isResourceId(target.message_id) &&
    typeof target.part === 'string' &&
    ['message', 'text', 'bubble', 'attachment'].includes(target.part) &&
    isCount(target.index) &&
    target.index <= 2_147_483_647 &&
    (target.part !== 'message' || target.index === 0) &&
    (author === null || author === 'user' || author === 'assistant' || author === 'system') &&
    typeof kind === 'string' &&
    ['text', 'image', 'video', 'audio', 'voice', 'link', 'status', 'unavailable'].includes(kind) &&
    typeof excerpt === 'string' &&
    (timestamp === null || isTimestampMs(timestamp)) &&
    (image === null ||
      (typeof image === 'string' &&
        /^(?:data:image\/(?:jpeg|png|webp|gif);base64,|https?:\/\/|\/api\/companion\/asset\/)/i.test(image)))
  )
}

export function readStoredQuote(raw: string | null): MessageQuote | null {
  if (!raw) {
    return null
  }
  try {
    const value: unknown = JSON.parse(raw)
    return isMessageQuote(value) ? value : null
  } catch {
    return null
  }
}
