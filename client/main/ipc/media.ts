import path from 'node:path'

import type { WebContents } from 'electron'

import {
  type AttachmentVideoUploadPayload,
  type AttachmentVideoUploadResult,
  type AudioUploadPayload,
  type AudioUploadResult,
  isChatUploadUrl,
  type MediaTtsPayload,
  VIDEO_UPLOAD_MAX_MIB,
  type VoiceSampleUploadPayload,
  type VoiceSampleUploadResult
} from '@ipc/contracts'

import { isResourceId } from '../../../shared/resource-id'
import type { BackendHttp } from '../backend/http'
import { readUserSelectedFile } from '../security/hardening'
import type { GetCurrentAuth } from '../shared/backend-port'
import type { MainIpc } from '../shared/ipc'
import { parseDataUrl } from '../shared/mime'

import { apiResult } from './api-result'
import { createBackendCaller } from './connection'
import { createSpeechService } from './tts'

const AUDIO_UPLOAD_MAX_BYTES = 24 * 1024 * 1024
const ATTACH_VIDEO_TIMEOUT_MS = 120_000

type MediaUploadOperation = 'media.upload_chat_audio' | 'media.upload_chat_video' | 'media.upload_voice_reference'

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
    value.url.trim().length > 0 &&
    'mime_type' in value &&
    typeof value.mime_type === 'string' &&
    /^audio\/[\w.+-]+/.test(value.mime_type) &&
    'duration' in value &&
    typeof value.duration === 'number' &&
    Number.isFinite(value.duration) &&
    value.duration > 0
  )
}

interface MediaIpcDeps {
  spiritagentHome: string
  prepareAudioOutput: () => Promise<void>
  getCurrentAuth: GetCurrentAuth
  invokeApi: BackendHttp['invoke']
  ipcMain: MainIpc
  log?: (msg: string) => void
}

export function registerMediaIpc({
  spiritagentHome,
  prepareAudioOutput,
  getCurrentAuth,
  invokeApi,
  ipcMain,
  log = () => {}
}: MediaIpcDeps): {
  authChanged: () => void
  clearAccountCache: (accountId: string) => Promise<void>
} {
  ipcMain.handle('spiritagent:media:prepare-output', () => prepareAudioOutput())
  const callBackend = createBackendCaller({ getCurrentAuth })
  const speech = createSpeechService({ spiritagentHome, invokeApi, callBackend, log })
  let mediaSession: ReturnType<typeof startSession> | undefined

  function startSession(accountId: string, sessionId: string) {
    const controller = new AbortController()

    const assertCurrent = () => {
      authChanged()
      controller.signal.throwIfAborted()
    }

    return {
      accountId,
      sessionId,
      controller,
      assertCurrent,
      tts: speech.open(accountId, controller.signal, assertCurrent)
    }
  }

  const authChanged = (): void => {
    if (mediaSession && mediaSession.sessionId !== getCurrentAuth()?.sessionId) {
      mediaSession.controller.abort(new Error('Media account changed'))
      mediaSession = undefined
    }
  }

  function requireSession(authSessionId: string) {
    authChanged()
    const auth = getCurrentAuth()

    if (!auth || auth.sessionId !== authSessionId) {
      throw new Error('Media authentication changed before dispatch')
    }

    mediaSession ??= startSession(auth.accountId, auth.sessionId)

    return mediaSession
  }

  const callUpload = async (
    sender: WebContents,
    authSessionId: string,
    operation: MediaUploadOperation,
    prepare: (assertCurrent: () => void) => FormData | Promise<FormData>
  ) => {
    const { controller, assertCurrent } = requireSession(authSessionId)
    const { signal } = controller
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

  ipcMain.handle(
    'spiritagent:media:audio-upload',
    apiResult(async (event, payload: AudioUploadPayload): Promise<AudioUploadResult> => {
      const authSessionId = payload.authSessionId

      if (!isResourceId(payload.sessionId)) {
        throw new Error('Invalid audio upload')
      }

      const parsed = await callUpload(event.sender, authSessionId, 'media.upload_chat_audio', () => {
        const form = createAudioUploadForm(payload.dataUrl, payload.filename, 'Invalid audio upload')
        form.append('session_id', payload.sessionId)

        return form
      })

      if (!isAudioUploadResult(parsed) || !isChatUploadUrl(parsed.url, payload.sessionId, 'audio')) {
        throw new Error('Backend audio upload returned invalid metadata')
      }

      return { url: parsed.url, mime_type: parsed.mime_type, duration: parsed.duration }
    })
  )

  ipcMain.handle(
    'spiritagent:media:voice-sample-upload',
    apiResult(async (event, payload: VoiceSampleUploadPayload): Promise<VoiceSampleUploadResult> => {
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
    })
  )

  ipcMain.handle(
    'spiritagent:media:tts',
    apiResult(async (event, payload: MediaTtsPayload) =>
      requireSession(payload?.authSessionId).tts.synthesize(event.sender, payload)
    )
  )

  ipcMain.handle('spiritagent:media:tts-cancel', ({ sender }, id) => {
    mediaSession?.tts.cancel(sender, id)
  })

  ipcMain.handle(
    'spiritagent:media:video-upload',
    apiResult(async (event, payload: AttachmentVideoUploadPayload): Promise<AttachmentVideoUploadResult> => {
      const authSessionId = payload.authSessionId

      if (typeof payload.path !== 'string' || !payload.path || !isResourceId(payload.sessionId)) {
        throw new Error('Invalid video upload')
      }

      const parsed = await callUpload(event.sender, authSessionId, 'media.upload_chat_video', async assertCurrent => {
        const { data, resolvedPath } = await readUserSelectedFile(payload.path, {
          authSessionId,
          maxBytes: VIDEO_UPLOAD_MAX_MIB * 1024 ** 2,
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

      if (!isChatUploadUrl(parsed?.url, payload.sessionId, 'video')) {
        throw new Error('Backend video upload returned invalid metadata')
      }

      return { url: parsed.url }
    })
  )

  return {
    authChanged,
    clearAccountCache: async accountId => {
      if (mediaSession?.accountId === accountId) {
        mediaSession.controller.abort(new Error('Media account cleared'))
        mediaSession = undefined
      }

      await speech.clear(accountId)
    }
  }
}
