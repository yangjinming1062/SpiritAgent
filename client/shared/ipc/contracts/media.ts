import { isRecord } from '../../../../shared/is-record'
import { isResourceId } from '../../../../shared/resource-id'
import { isCount } from '../../../../shared/validation'

export const VIDEO_UPLOAD_MAX_MIB = 512

export interface AssetRequest {
  url: string
  preferCache?: boolean
  reload?: boolean
}

export interface DesktopAssetRequest extends AssetRequest {
  accountId: string | null
  authSessionId: string | null
}

export interface VoicePlaybackRecord {
  listened: boolean
  positionSeconds: number
  read: boolean
}

export interface VoicePlaybackSnapshot {
  records: Record<string, VoicePlaybackRecord>
  revision: number
}

export interface VoicePlaybackScope {
  authSessionId: string
  sessionId: string
}

export type VoicePlaybackUpdate = VoicePlaybackScope & {
  messageId: string
  bubbleIndex: number
} & ({ kind: 'read' } | ({ kind: 'progress' } & VoicePlaybackRecord))

export interface VoicePlaybackPatch {
  key: string
  record: VoicePlaybackRecord
  revision: number
}

export interface VoicePlaybackRemoval extends VoicePlaybackScope {
  messageIds?: string[]
}

export interface VoicePlaybackChanged extends VoicePlaybackScope {
  change: VoicePlaybackPatch | VoicePlaybackSnapshot
}

export function voicePlaybackKey(messageId: string, bubbleIndex: number): string {
  return `${messageId}:${bubbleIndex}`
}

export function isVoicePlaybackRecord(value: unknown): value is VoicePlaybackRecord {
  return (
    isRecord(value) &&
    typeof value.listened === 'boolean' &&
    typeof value.read === 'boolean' &&
    typeof value.positionSeconds === 'number' &&
    Number.isFinite(value.positionSeconds) &&
    value.positionSeconds >= 0
  )
}

export function sameVoicePlayback(a: VoicePlaybackRecord | undefined, b: VoicePlaybackRecord) {
  return a?.positionSeconds === b.positionSeconds && a.listened === b.listened && a.read === b.read
}

function validKey(key: unknown): key is string {
  if (typeof key !== 'string') {
    return false
  }

  const separator = key.indexOf(':')
  const id = key.slice(0, separator)
  const index = Number(key.slice(separator + 1))

  return isResourceId(id) && isCount(index) && key === voicePlaybackKey(id, index)
}

export function parseVoicePlaybackPatch(value: unknown): VoicePlaybackPatch {
  if (
    !isRecord(value) ||
    !isCount(value.revision) ||
    !value.revision ||
    !validKey(value.key) ||
    !isVoicePlaybackRecord(value.record)
  ) {
    throw new Error('Invalid voice playback update')
  }

  return { key: value.key, revision: value.revision, record: value.record }
}

export function parseVoicePlaybackSnapshot(value: unknown): VoicePlaybackSnapshot {
  if (!isRecord(value) || !isRecord(value.records) || !isCount(value.revision)) {
    throw new Error('Invalid voice playback snapshot')
  }

  const records: Record<string, VoicePlaybackRecord> = {}

  for (const key of Object.keys(value.records)) {
    const record = value.records[key]

    if (!validKey(key) || !isVoicePlaybackRecord(record)) {
      throw new Error('Invalid voice playback record')
    }

    records[key] = { listened: record.listened, positionSeconds: record.positionSeconds, read: record.read }
  }

  return { records, revision: value.revision }
}

export interface AudioUploadPayload {
  authSessionId: string
  dataUrl: string
  filename: string
  sessionId: string
}

export interface AudioUploadResult {
  url: string
  mime_type: string
  duration: number
}

export interface VoiceSampleUploadPayload {
  authSessionId: string
  dataUrl: string
  filename: string
}

export interface VoiceSampleUploadResult extends AudioUploadResult {
  sample_id: string
}

export interface MediaTtsPayload {
  authSessionId: string
  requestId: string
  persist: boolean
  text: string
  voice: string
}

export interface AttachmentVideoUploadPayload {
  authSessionId: string
  path: string
  sessionId: string
}

export interface AttachmentVideoUploadResult {
  url: string
}

// 音频只返回站内地址，视频可带公开前缀；二者均须归上传会话。
export function isChatUploadUrl(url: unknown, sessionId: string, type: 'audio' | 'video'): url is string {
  if (typeof url !== 'string' || url.length > 2048) {
    return false
  }

  const pattern =
    type === 'audio'
      ? /^\/api\/media\/audios\/(\d+)\/[\w-]{10,64}\.(?:webm|ogg|wav|mp3|m4a|flac)$/
      : /^(?:https?:\/\/[^\s?#]+)?\/api\/media\/videos\/(\d+)\/[\w-]{10,64}\.(?:mp4|mov)$/

  return pattern.exec(url)?.[1] === sessionId
}
