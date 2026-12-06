import { useStore } from '@nanostores/react'
import { useCallback, useEffect, useRef, useState } from 'react'

import type { ConversationViewController } from '@/features/conversation'
import { captureAuthScope } from '@/shared/lib/authed-api'
import { blobToDataUrl } from '@/shared/lib/blob-data-url'
import { log } from '@/shared/lib/log'
import { mediaApi } from '@/shared/platform/desktop'
import { presentationPorts } from '@/shared/presentation-ports'
import { getSpiritAgentConfig } from '@/shared/spiritagent'
import { $auth } from '@/shared/store/auth'
import { getStrings } from '@/shared/strings'
import type { MessageQuote } from '@protocol'
import { errorMessage } from '@runtime'

import { CHAT_AUDIO_CONSTRAINTS } from './audio-constraints'

// 原始录音落到会话附件；后端优先原生音频，必要时转写。
const PREFERRED_OPUS_MIME_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/ogg',
  'audio/mp4;codecs=opus',
  'audio/mp4'
] as const

function getSupportedOpusMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return undefined
  }

  return PREFERRED_OPUS_MIME_TYPES.find(type => MediaRecorder.isTypeSupported(type))
}

function getAudioExtensionForMime(mime: string): string {
  if (mime.includes('wav')) {
    return 'wav'
  }

  if (mime.includes('mp3') || mime.includes('mpeg')) {
    return 'mp3'
  }

  if (mime.includes('ogg')) {
    return 'ogg'
  }

  if (mime.includes('mp4')) {
    return 'm4a'
  }

  return 'webm'
}

// 嗅探后端/Runner 抛出的"忙/背压/限流"消息，用于给用户区别提示。
const BUSY_ERROR_PATTERN = /busy|backpressure|rate limit/i

function isMediaBusyError(err: unknown): boolean {
  return BUSY_ERROR_PATTERN.test(errorMessage(err))
}

function stopTracks(stream: MediaStream | null): void {
  stream?.getTracks().forEach(track => track.stop())
}

let recordingOwner: symbol | null = null

interface Recording {
  recorder: MediaRecorder
  quote: MessageQuote | null
  stopRequested: boolean
  completed: Promise<Blob | null>
  finish: (interrupted: boolean) => void
}

type Options = {
  runtime: ConversationViewController
  eligible?: boolean
  isReadOnlySession?: boolean
  /** 录制与上传的活动占用，由对话输入侧提供。 */
  beginInputActivity: (activity: 'recording' | 'uploading') => () => void
  /** 发送附件前确保存在会话。 */
  ensureSession: () => Promise<string>
  /** 同步对话语音条的录音状态。 */
  setRecordingState: (recording: boolean) => void
}

// 语音消息生命周期管理：录音、自动停止、全局事件解绑、音轨清理与附件发送。

export function useVoiceRecorder({
  beginInputActivity,
  eligible = true,
  ensureSession,
  isReadOnlySession,
  runtime,
  setRecordingState
}: Options): {
  recording: boolean
  uploadingVoice: boolean
  start: () => void
  stop: () => Promise<void>
} {
  const auth = useStore($auth)
  const authSessionId = auth.kind === 'authenticated' ? auth.snapshot.sessionId : null
  const { markAssistantTerminal, enqueueDraftMessage, $quote, $pendingQuote } = runtime
  const [recording, setRecording] = useState(false)
  const [uploadingVoice, setUploadingVoice] = useState(false)
  const ownerToken = useRef(Symbol('recording-view'))
  const scopeRef = useRef({ runtime, eligible })
  scopeRef.current = { runtime, eligible }

  const isCurrent = useCallback(
    (): boolean =>
      !unmountedRef.current && runtime.isCurrent() && scopeRef.current.runtime === runtime && scopeRef.current.eligible,
    [runtime]
  )

  const recordingRef = useRef<Recording | null>(null)
  const autoStopRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const configRef = useRef<{ voice?: { max_recording_seconds?: number } }>({})
  const startPendingRef = useRef<Promise<void> | null>(null)
  const stopRef = useRef<() => Promise<void>>(async () => {})
  const unmountedRef = useRef(false)
  const operationRef = useRef(0)
  const finishRecordingActivity = useRef<(() => void) | null>(null)
  const finishUploadActivity = useRef<(() => void) | null>(null)

  useEffect(() => {
    const authCurrent = captureAuthScope()
    let disposed = false
    configRef.current = {}

    if (!authSessionId || !authCurrent) {
      return
    }

    void getSpiritAgentConfig()
      .then(c => {
        if (!disposed && authCurrent()) {
          configRef.current = { voice: c.voice }
        }
      })
      .catch((error: unknown) => {
        if (!disposed && authCurrent()) {
          // 读取失败时按默认时长上限录音。
          log.warn('voice-recorder', 'Could not load recording limit', error)
        }
      })

    return () => {
      disposed = true
    }
  }, [authSessionId])

  const cancelAutoStop = useCallback(() => {
    if (autoStopRef.current) {
      clearTimeout(autoStopRef.current)
      autoStopRef.current = null
    }
  }, [])

  // 结束录音态；卸载后不再回写语音链路。
  const endRecording = useCallback(() => {
    setRecording(false)
    finishRecordingActivity.current?.()
    finishRecordingActivity.current = null

    if (recordingOwner === ownerToken.current) {
      recordingOwner = null
      setRecordingState(false)
    }
  }, [setRecordingState])

  // 中止录音并释放录制器与麦克风；operation 递增作废在途转写与等待中的 start。
  const abortRecording = useCallback(() => {
    operationRef.current++
    startPendingRef.current = null
    const capture = recordingRef.current
    recordingRef.current = null
    capture?.finish(true)

    cancelAutoStop()
    endRecording()
    finishUploadActivity.current?.()
    finishUploadActivity.current = null
    setUploadingVoice(false)
  }, [cancelAutoStop, endRecording])

  const stop = useCallback(async () => {
    const auth = $auth.get()
    const authCurrent = captureAuthScope()

    if (auth.kind !== 'authenticated' || !authCurrent) {
      return
    }

    const operation = operationRef.current
    const recordingCurrent = (): boolean => authCurrent() && isCurrent() && operation === operationRef.current

    if (startPendingRef.current && !recordingRef.current) {
      abortRecording()

      return
    }

    if (!recordingCurrent()) {
      return
    }

    cancelAutoStop()

    const capture = recordingRef.current

    if (!capture || capture.stopRequested) {
      return
    }

    const { recorder, quote } = capture
    capture.stopRequested = true

    try {
      // inactive 的录制器仍可能有最后一次 dataavailable / stop 排队。
      if (recorder.state !== 'inactive') {
        recorder.stop()
      }
    } catch (error) {
      log.warn('voice-recorder', 'Recording failed to stop:', error)
      capture.finish(true)
    }

    const blob = await capture.completed

    if (!recordingCurrent() || recordingRef.current !== capture) {
      return
    }

    recordingRef.current = null

    if (!blob || blob.size === 0) {
      endRecording()
      presentationPorts().setSpriteState('idle')

      return
    }

    presentationPorts().setSpriteState('thinking')
    const finishUpload = beginInputActivity('uploading')
    finishUploadActivity.current = finishUpload
    setUploadingVoice(true)
    endRecording()

    try {
      if (isReadOnlySession) {
        return
      }

      const sessionId = await ensureSession()

      if (!recordingCurrent()) {
        return
      }

      const dataUrl = await blobToDataUrl(blob)

      if (!recordingCurrent()) {
        return
      }

      const uploaded = await mediaApi().media.uploadAudio({
        authSessionId: auth.snapshot.sessionId,
        dataUrl,
        filename: `voice.${getAudioExtensionForMime(blob.type)}`,
        sessionId
      })

      if (!recordingCurrent()) {
        return
      }

      const attachments = [{ type: 'audio' as const, url: uploaded.url }]
      enqueueDraftMessage(sessionId, { text: '', attachments }, quote)
    } catch (err) {
      log.warn('voice-recorder', 'Voice message send failed:', err)

      if (recordingCurrent()) {
        presentationPorts().setSpriteState('idle', { force: true })
        markAssistantTerminal({
          error: isMediaBusyError(err)
            ? getStrings().chat.voiceInput.busy
            : errorMessage(err, getStrings().chat.sendFailed)
        })
      }
    } finally {
      finishUpload()

      if (finishUploadActivity.current === finishUpload) {
        finishUploadActivity.current = null
        setUploadingVoice(false)
      }
    }
  }, [
    abortRecording,
    beginInputActivity,
    ensureSession,
    isReadOnlySession,
    markAssistantTerminal,
    enqueueDraftMessage,
    isCurrent,
    cancelAutoStop,
    endRecording
  ])

  stopRef.current = stop

  const start = useCallback(() => {
    if (
      !isCurrent() ||
      isReadOnlySession ||
      $pendingQuote.get() ||
      recordingOwner !== null ||
      startPendingRef.current ||
      recordingRef.current !== null ||
      finishUploadActivity.current !== null
    ) {
      return
    }

    const quote = $quote.get()
    recordingOwner = ownerToken.current
    finishRecordingActivity.current = beginInputActivity('recording')
    const operation = ++operationRef.current
    setRecordingState(true)
    let pending: Promise<void> | null = null
    pending = (async () => {
      let stream: MediaStream | null = null

      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: CHAT_AUDIO_CONSTRAINTS })

        // 等待麦克风期间失去资格，即使重新活动也不能恢复旧录音。
        if (!isCurrent() || operation !== operationRef.current) {
          stopTracks(stream)

          if (operation === operationRef.current) {
            endRecording()
          }

          return
        }

        const mimeType = getSupportedOpusMimeType()
        const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream)

        const chunks: Blob[] = []
        let resolve!: (blob: Blob | null) => void

        const completed = new Promise<Blob | null>(complete => {
          resolve = complete
        })

        const capture: Recording = {
          recorder,
          quote,
          stopRequested: false,
          completed,
          finish: interrupted => {
            recorder.ondataavailable = null
            recorder.onstop = null
            recorder.onerror = null
            stopTracks(recorder.stream)

            if (recorder.state !== 'inactive') {
              try {
                recorder.stop()
              } catch (error) {
                log.warn('voice-recorder', 'Interrupted recording could not be stopped:', error)
              }
            }

            const type = recorder.mimeType || mimeType || 'audio/webm'
            resolve(!interrupted && chunks.length ? new Blob(chunks, { type }) : null)

            if (interrupted && recordingRef.current === capture) {
              recordingRef.current = null
              cancelAutoStop()
              endRecording()

              if (isCurrent() && operation === operationRef.current) {
                markAssistantTerminal({ error: getStrings().chat.voiceInput.micUnavailable })
                presentationPorts().setSpriteState('idle')
              }
            }
          }
        }

        recordingRef.current = capture

        recorder.ondataavailable = e => {
          if (e.data.size > 0) {
            chunks.push(e.data)
          }
        }

        recorder.onstop = () => capture.finish(!capture.stopRequested)

        recorder.onerror = error => {
          log.warn('voice-recorder', 'Recording interrupted:', error.type)
          capture.finish(true)
        }

        setRecording(true)
        presentationPorts().setSpriteState('listening')
        recorder.start()

        const cap = configRef.current.voice?.max_recording_seconds ?? 60

        if (cap > 0) {
          autoStopRef.current = setTimeout(() => {
            if (recordingRef.current === capture) {
              void stopRef.current()
            }
          }, cap * 1000)
        }
      } catch (err) {
        log.warn('voice-recorder', 'Recording failed to start:', err)
        // 构造或启动录音失败都要就地停轨并复位，否则麦克风指示灯常亮、按钮停在录音态。
        stopTracks(stream)

        if (isCurrent() && operation === operationRef.current && recordingOwner === ownerToken.current) {
          const capture = recordingRef.current
          recordingRef.current = null
          capture?.finish(true)
          endRecording()
          markAssistantTerminal({ error: getStrings().chat.voiceInput.micUnavailable })
          presentationPorts().setSpriteState('idle')
        }
      } finally {
        if (startPendingRef.current === pending) {
          startPendingRef.current = null
        }
      }
    })()
    startPendingRef.current = pending
  }, [
    beginInputActivity,
    cancelAutoStop,
    endRecording,
    isCurrent,
    isReadOnlySession,
    markAssistantTerminal,
    setRecordingState,
    $quote,
    $pendingQuote
  ])

  useEffect(() => {
    if (eligible) {
      return
    }

    abortRecording()
  }, [eligible, abortRecording])

  // 即使还在等麦克风权限，松开按钮也结束本次录音请求。
  useEffect(() => {
    const handleGlobalMouseUp = () => {
      if (startPendingRef.current || recordingRef.current) {
        void stopRef.current()
      }
    }

    window.addEventListener('mouseup', handleGlobalMouseUp)

    return () => {
      window.removeEventListener('mouseup', handleGlobalMouseUp)
    }
  }, [])

  // 卸载清理：关闭音轨，避免 OS 级别麦克风指示灯保持亮起。
  useEffect(() => {
    unmountedRef.current = false

    return () => {
      unmountedRef.current = true
      abortRecording()
    }
  }, [runtime, abortRecording])

  return { recording, uploadingVoice, start, stop }
}
