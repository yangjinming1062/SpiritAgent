import path from 'node:path'

import type { IpcMain, WebContents } from 'electron'

import {
  type AttachmentVideoUploadPayload,
  type AttachmentVideoUploadResult,
  type AudioUploadPayload,
  type AudioUploadResult,
  IPC,
  type MediaTtsPayload,
  type VoiceSampleUploadPayload,
  type VoiceSampleUploadResult
} from '@ipc/contracts'
import { errorMessage, sleep } from '@runtime'

import { speechText } from '../../shared/speech-text'
import type { BackendHttp } from '../backend/http'
import { readUserSelectedFile } from '../security/hardening'
import type { BackendConnection } from '../shared/backend-port'
import * as store from '../shared/lib/runner-config-store'
import { dataUrlFromBuffer, parseDataUrl } from '../shared/mime'
import { createSerialQueue } from '../shared/utils'

import { registerApiResult } from './api-result'
import { createBackendCaller, type GetCurrentAuth } from './connection'
import { createTtsDiskCache } from './tts-disk-cache'

const TTS_MAX_TEXT_CHARS = 4000
const AUDIO_UPLOAD_MAX_BYTES = 24 * 1024 * 1024
const ATTACH_VIDEO_MAX_BYTES = 512 * 1024 * 1024
const ATTACH_VIDEO_TIMEOUT_MS = 120_000
const DEFAULT_TTS_LANGUAGE = 'zh'
const MIN_TTS_INTERVAL_MS = 750
const TTS_MAX_CLOUD_REQUESTS = 9
const TTS_CACHE_MAX_ENTRIES = 100
const TTS_CACHE_TTL_MS = 10 * 60 * 1000

interface TtsClip {
  dataUrl: string
  mimeType: string
  persisted?: Promise<boolean>
}

type MediaUploadOperation = 'media.upload_chat_audio' | 'media.upload_chat_video' | 'media.upload_voice_reference'

let ttsSeq = 0
const ttsAudioCache = new Map<string, { clip: TtsClip; expiresAt: number }>()
const inflightTts = new Map<string, Promise<TtsClip>>()

function createAudioUploadForm(dataUrl: unknown, filename: string, invalidMessage: string): FormData {
  if (typeof dataUrl !== 'string' || dataUrl.length > Math.ceil((AUDIO_UPLOAD_MAX_BYTES * 4) / 3) + 256) {
    throw new Error(invalidMessage)
  }

  const { data, mime } = parseDataUrl(dataUrl)

  if (data.length === 0 || data.length > AUDIO_UPLOAD_MAX_BYTES || !mime.startsWith('audio/')) {
    throw new Error(invalidMessage)
  }

  const form = new FormData()
  form.append('file', new Blob([data], { type: mime }), path.basename(filename))

  return form
}

function isAudioUploadResult(value: unknown): value is AudioUploadResult {
  return (
    !!value &&
    typeof value === 'object' &&
    'url' in value &&
    typeof value.url === 'string' &&
    'mime_type' in value &&
    typeof value.mime_type === 'string' &&
    'duration' in value &&
    typeof value.duration === 'number' &&
    Number.isFinite(value.duration) &&
    value.duration > 0
  )
}

function formatKv(
  prefix: string,
  event: string,
  base: Record<string, unknown>,
  extra: Record<string, unknown> = {}
): string {
  const fmt = ([k, v]: [string, unknown]) => `${k}=${typeof v === 'string' ? JSON.stringify(v) : String(v)}`

  const parts = [...Object.entries(base), ...Object.entries(extra)]
    .filter(([, v]) => v !== null && v !== undefined && v !== false)
    .map(fmt)

  return `${prefix} ${event} ${parts.join(' ')}`
}

function makeLog(
  log: (msg: string) => void,
  prefix: string,
  base: Record<string, unknown>
): (event: string, extra?: Record<string, unknown>) => void {
  return (event, extra = {}) => log(formatKv(prefix, event, base, extra))
}

async function ttsViaBackend({
  connection,
  invokeApi,
  language,
  signal,
  text,
  voice
}: {
  connection: BackendConnection
  invokeApi: BackendHttp['invoke']
  language?: string
  signal: AbortSignal
  text: string
  voice?: string
}): Promise<{ buffer: Buffer; mimeType: string; voiceOut?: string }> {
  let mimeType = 'audio/mpeg'
  let voiceOut: string | undefined

  const bytes = await invokeApi(
    connection.baseUrl,
    connection.token || undefined,
    'media.text_to_speech',
    {
      body: { text, ...(voice ? { voice } : {}), ...(language ? { language } : {}) }
    },
    {
      timeoutMs: 0,
      signal,
      onResponse: response => {
        mimeType = response.headers.get('content-type') || 'audio/mpeg'
        voiceOut = response.headers.get('x-voice-used') || undefined
      }
    }
  )

  return {
    buffer: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    mimeType,
    voiceOut
  }
}

function getCachedTts(key: string): TtsClip | null {
  const entry = ttsAudioCache.get(key)

  if (!entry) {
    return null
  }

  if (Date.now() > entry.expiresAt) {
    ttsAudioCache.delete(key)

    return null
  }

  ttsAudioCache.delete(key)
  ttsAudioCache.set(key, entry)

  return entry.clip
}

function setCachedTts(key: string, clip: TtsClip): TtsClip {
  if (ttsAudioCache.size >= TTS_CACHE_MAX_ENTRIES) {
    const oldestKey = ttsAudioCache.keys().next().value

    if (oldestKey !== undefined) {
      ttsAudioCache.delete(oldestKey)
    }
  }

  ttsAudioCache.set(key, { clip, expiresAt: Date.now() + TTS_CACHE_TTL_MS })

  return clip
}

interface MediaIpcDeps {
  spiritagentHome: string
  prepareAudioOutput: () => Promise<void>
  ensureBackend: () => Promise<BackendConnection>
  getCurrentAuth: GetCurrentAuth
  getSelectedAccountId: () => string | null
  invokeApi: BackendHttp['invoke']
  ipcMain: IpcMain
  log?: (msg: string) => void
}

export function registerMediaIpc({
  spiritagentHome,
  prepareAudioOutput,
  ensureBackend,
  getCurrentAuth,
  getSelectedAccountId,
  invokeApi,
  ipcMain,
  log = () => {}
}: MediaIpcDeps): {
  authChanged: () => void
  clearAccountCache: (accountId: string) => Promise<void>
} {
  ipcMain.handle(IPC.invoke.mediaPrepareOutput, () => prepareAudioOutput())
  const diskCache = createTtsDiskCache({ spiritagentHome })
  const enqueueCloudTts = createSerialQueue()
  const callBackend = createBackendCaller({ ensureBackend, getCurrentAuth })
  let pendingCloudTts = 0
  let lastCloudTts = -Infinity
  let mediaSession: { accountId: string; controller: AbortController; sessionId: string } | undefined

  const authChanged = (): void => {
    if (mediaSession && mediaSession.sessionId !== getCurrentAuth()?.sessionId) {
      mediaSession.controller.abort(new Error('Media account changed'))
      mediaSession = undefined
    }
  }

  function accountSignal(accountId: string | null, authSessionId: string | undefined): AbortSignal {
    authChanged()

    if (!accountId || !authSessionId || getCurrentAuth()?.sessionId !== authSessionId) {
      throw new Error('Media authentication changed before dispatch')
    }

    mediaSession ??= { accountId, sessionId: authSessionId, controller: new AbortController() }

    return mediaSession.controller.signal
  }

  const callUpload = async (
    sender: WebContents,
    authSessionId: string,
    operation: MediaUploadOperation,
    prepare: (assertCurrent: () => void) => FormData | Promise<FormData>
  ) => {
    const signal = accountSignal(getSelectedAccountId(), authSessionId)

    const assertCurrent = (): void => {
      authChanged()
      signal.throwIfAborted()
    }

    const form = await prepare(assertCurrent)
    assertCurrent()

    const result = await callBackend(sender, connection => {
      assertCurrent()

      return invokeApi(
        connection.baseUrl,
        connection.token || undefined,
        operation,
        { body: form },
        { signal, timeoutMs: ATTACH_VIDEO_TIMEOUT_MS }
      )
    })

    assertCurrent()

    return result
  }

  registerApiResult(
    ipcMain,
    IPC.invoke.mediaAudioUpload,
    async (event, payload: AudioUploadPayload): Promise<AudioUploadResult> => {
      const authSessionId = payload.authSessionId

      if (!/^\d+$/.test(payload.sessionId)) {
        throw new Error('Invalid audio upload')
      }

      const parsed = await callUpload(event.sender, authSessionId, 'media.upload_chat_audio', () => {
        const form = createAudioUploadForm(payload.dataUrl, payload.filename, 'Invalid audio upload')
        form.append('session_id', payload.sessionId)

        return form
      })

      if (!isAudioUploadResult(parsed)) {
        throw new Error('Backend audio upload returned invalid metadata')
      }

      return { url: parsed.url, mime_type: parsed.mime_type, duration: parsed.duration }
    }
  )

  registerApiResult(
    ipcMain,
    IPC.invoke.mediaVoiceSampleUpload,
    async (event, payload: VoiceSampleUploadPayload): Promise<VoiceSampleUploadResult> => {
      const authSessionId = payload.authSessionId

      if (typeof payload.filename !== 'string' || !payload.filename.trim()) {
        throw new Error('Invalid voice sample upload')
      }

      const parsed = await callUpload(event.sender, authSessionId, 'media.upload_voice_reference', () =>
        createAudioUploadForm(payload.dataUrl, payload.filename, 'Invalid voice sample upload')
      )

      if (
        !isAudioUploadResult(parsed) ||
        !('sample_id' in parsed) ||
        typeof parsed.sample_id !== 'string' ||
        !parsed.sample_id
      ) {
        throw new Error('Backend voice sample upload returned invalid metadata')
      }

      return {
        sample_id: parsed.sample_id,
        url: parsed.url,
        mime_type: parsed.mime_type,
        duration: parsed.duration
      }
    }
  )

  registerApiResult(ipcMain, IPC.invoke.mediaTts, async (event, payload: MediaTtsPayload) => {
    const ttsId = ++ttsSeq
    const text = speechText(payload.text)

    if (!text) {
      throw new Error('text is required')
    }

    if (text.length > TTS_MAX_TEXT_CHARS) {
      throw new Error(`Text too long (${text.length} chars; max ${TTS_MAX_TEXT_CHARS})`)
    }

    const voice = payload.voice ?? ''
    const accountId = getSelectedAccountId()
    const authSessionId = getCurrentAuth()?.sessionId

    if (!accountId || !authSessionId) {
      throw new Error('An authenticated account is required for TTS')
    }

    const signal = accountSignal(accountId, authSessionId)

    const assertTtsAccount = (): void => {
      signal.throwIfAborted()

      if (getSelectedAccountId() !== accountId || getCurrentAuth()?.sessionId !== authSessionId) {
        throw new Error('TTS account changed')
      }
    }

    // TTS 语言统一由主进程配置解析，渲染层不传。
    const configLanguage = store.read().language
    const language = typeof configLanguage === 'string' && configLanguage ? configLanguage : DEFAULT_TTS_LANGUAGE
    const persist = payload.persist
    const startedAt = Date.now()

    const ttsLog = makeLog(log, '[tts]', {
      chars: text.length,
      ctx: payload.context || 'default',
      id: ttsId,
      lang: language,
      persist,
      voice: voice || null
    })

    ttsLog('start')

    const cacheKey = JSON.stringify([accountId, voice, language, text])
    const pendingKey = JSON.stringify([accountId, authSessionId, voice, language, text])
    assertTtsAccount()
    const cached = getCachedTts(cacheKey)

    const finish = async (clip: TtsClip) => {
      assertTtsAccount()

      if (persist && clip.mimeType === 'audio/mpeg') {
        const save = (clip.persisted ??= diskCache.write({
          accountId,
          buffer: parseDataUrl(clip.dataUrl).data,
          language,
          mimeType: clip.mimeType,
          text,
          voice
        }))

        try {
          await save
        } catch (error) {
          if (clip.persisted === save) {
            clip.persisted = undefined
            ttsLog('persist_failed', { error: errorMessage(error) })
          }
        }
      }

      assertTtsAccount()

      return { dataUrl: clip.dataUrl, mimeType: clip.mimeType }
    }

    if (cached) {
      ttsLog('done', { cached: true, ms: Date.now() - startedAt, route: 'memory' })

      return finish(cached)
    }

    const pending = inflightTts.get(pendingKey)

    if (pending) {
      ttsLog('join', { route: 'inflight' })

      return finish(await pending)
    }

    const task = (async () => {
      if (persist) {
        assertTtsAccount()
        const hit = await diskCache.read({ accountId, language, text, voice })
        assertTtsAccount()

        if (hit) {
          ttsLog('done', { bytes: hit.length, cached: true, ms: Date.now() - startedAt, route: 'disk' })

          return setCachedTts(cacheKey, {
            dataUrl: dataUrlFromBuffer(hit, 'audio/mpeg'),
            mimeType: 'audio/mpeg',
            persisted: Promise.resolve(true)
          })
        }
      }

      // 云端间隔只约束真实出网请求；磁盘命中不占云端额度。
      if (pendingCloudTts >= TTS_MAX_CLOUD_REQUESTS) {
        throw new Error('TTS is busy: queue is full')
      }

      pendingCloudTts++

      return enqueueCloudTts(async () => {
        assertTtsAccount()
        const waitMs = MIN_TTS_INTERVAL_MS - (performance.now() - lastCloudTts)

        if (waitMs > 0) {
          await sleep(waitMs)
          assertTtsAccount()
        }

        const result = await callBackend(event.sender, connection => {
          assertTtsAccount()
          lastCloudTts = performance.now()

          return ttsViaBackend({ connection, invokeApi, language, signal, text, voice })
        })

        assertTtsAccount()

        ttsLog('done', {
          mime: result.mimeType,
          ms: Date.now() - startedAt,
          route: 'cloud',
          voice_out: result.voiceOut || null
        })

        return setCachedTts(cacheKey, {
          dataUrl: dataUrlFromBuffer(result.buffer, result.mimeType),
          mimeType: result.mimeType
        })
      }).finally(() => {
        pendingCloudTts--
      })
    })()

    inflightTts.set(pendingKey, task)

    try {
      return await finish(await task)
    } finally {
      if (inflightTts.get(pendingKey) === task) {
        inflightTts.delete(pendingKey)
      }
    }
  })

  registerApiResult(
    ipcMain,
    IPC.invoke.mediaVideoUpload,
    async (event, payload: AttachmentVideoUploadPayload): Promise<AttachmentVideoUploadResult> => {
      const authSessionId = payload.authSessionId

      if (
        typeof payload.path !== 'string' ||
        !payload.path ||
        typeof payload.sessionId !== 'string' ||
        !/^\d{1,20}$/.test(payload.sessionId)
      ) {
        throw new Error('Invalid video upload')
      }

      const parsed = await callUpload(event.sender, authSessionId, 'media.upload_chat_video', async assertCurrent => {
        const { data, resolvedPath } = await readUserSelectedFile(payload.path, {
          maxBytes: ATTACH_VIDEO_MAX_BYTES,
          purpose: 'Video attach'
        })

        assertCurrent()

        if (!data.length) {
          throw new Error('Video attach failed: the selected file is empty.')
        }

        const form = new FormData()
        form.append('file', new Blob([data], { type: 'application/octet-stream' }), path.basename(resolvedPath))
        form.append('session_id', payload.sessionId)

        return form
      })

      if (typeof parsed?.url !== 'string' || !parsed.url) {
        throw new Error('Backend video upload returned no url')
      }

      return { url: parsed.url }
    }
  )

  return {
    authChanged,
    clearAccountCache: async accountId => {
      if (mediaSession?.accountId === accountId) {
        mediaSession.controller.abort(new Error('Media account cleared'))
        mediaSession = undefined
      }

      const prefix = `[${JSON.stringify(accountId)},`

      for (const key of ttsAudioCache.keys()) {
        if (key.startsWith(prefix)) {
          ttsAudioCache.delete(key)
        }
      }

      for (const key of inflightTts.keys()) {
        if (key.startsWith(prefix)) {
          inflightTts.delete(key)
        }
      }

      await diskCache.clear(accountId)
    }
  }
}
