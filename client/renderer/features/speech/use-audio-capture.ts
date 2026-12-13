import { useStore } from '@nanostores/react'
import { useCallback, useLayoutEffect, useRef, useState } from 'react'

import { captureAuthScope } from '@/shared/lib/authed-api'
import { log } from '@/shared/lib/log'
import { $auth } from '@/shared/store/auth'
import { getStrings } from '@/shared/strings'

import { $callAudioBusy } from './call-audio-focus'
import { setVoiceRecording } from './voice-bar'

const FORMATS = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/ogg',
  'audio/mp4;codecs=opus',
  'audio/mp4'
]

type Microphone = { audio: true | MediaTrackConstraints; seconds: number }
type Clip = { blob: Blob; filename: string }
type Operation = { cancel: () => void; stop: () => void; recording: boolean }
type Activity = 'recording' | 'uploading'

let owner: Operation | null = null

function release(stream: MediaStream) {
  for (const track of stream.getTracks()) {
    track.stop()
  }
}

function filename(type: string): string {
  if (type.includes('mp4')) {
    return 'voice.m4a'
  }

  if (type.includes('mp3') || type.includes('mpeg')) {
    return 'voice.mp3'
  }

  if (type.includes('ogg')) {
    return 'voice.ogg'
  }

  if (type.includes('wav')) {
    return 'voice.wav'
  }

  return 'voice.webm'
}

async function record({ audio, seconds }: Microphone, job: Operation, signal: AbortSignal): Promise<Clip> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio })

  try {
    signal.throwIfAborted()
    const mimeType = FORMATS.find(value => MediaRecorder.isTypeSupported(value))
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
    const chunks: Blob[] = []
    const type = recorder.mimeType || mimeType || 'audio/webm'
    let stopping = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const events = new AbortController()

    try {
      const blob = await new Promise<Blob>((resolve, reject) => {
        const interrupted = () => reject(new Error('Microphone recording interrupted'))
        signal.addEventListener('abort', interrupted, { once: true, signal: events.signal })

        for (const track of stream.getTracks()) {
          track.addEventListener('ended', interrupted, { once: true, signal: events.signal })
        }

        recorder.ondataavailable = event => {
          if (event.data.size) {
            chunks.push(event.data)
          }
        }

        recorder.onerror = interrupted
        recorder.onstop = () => (stopping ? resolve(new Blob(chunks, { type })) : interrupted())
        recorder.start()

        job.stop = () => {
          if (stopping || signal.aborted) {
            return
          }

          stopping = true
          clearTimeout(timer)
          // 录制器进入 inactive 后，尾块和 stop 事件仍可能在队列里。
          timer = setTimeout(interrupted, 5000)

          try {
            if (recorder.state !== 'inactive') {
              recorder.stop()
            }
          } catch (error) {
            reject(error)
          }
        }

        if (seconds > 0) {
          timer = setTimeout(job.stop, seconds * 1000)
        }
      })

      return { blob, filename: filename(type) }
    } finally {
      events.abort()
      clearTimeout(timer)
      recorder.ondataavailable = recorder.onstop = recorder.onerror = null

      if (recorder.state !== 'inactive') {
        try {
          recorder.stop()
        } catch (error) {
          log.warn('voice-recorder', 'Could not stop recorder', error)
        }
      }
    }
  } finally {
    release(stream)
  }
}

export function useAudioCapture(
  active: boolean,
  begin: (activity: Activity) => () => void,
  failure: (error: unknown, activity: Activity) => void
) {
  const auth = useStore($auth)
  const session = auth.kind === 'authenticated' ? auth.snapshot.sessionId : null
  const callBusy = useStore($callAudioBusy)
  const pending = useRef<Operation | null>(null)
  const [phase, setPhase] = useState<Activity | null>(null)
  const cancel = useCallback(() => pending.current?.cancel(), [])
  useLayoutEffect(() => cancel, [active, session, cancel])
  useLayoutEffect(() => {
    if (callBusy && pending.current?.recording) {
      cancel()
    }
  }, [callBusy, cancel])

  async function start(
    source: Microphone | Clip,
    deliver: (clip: Clip, authSessionId: string, current: () => boolean) => Promise<void>
  ) {
    const scope = captureAuthScope()
    const recording = 'audio' in source

    if (!active || !session || !scope || pending.current || (recording && (owner || callBusy))) {
      return
    }

    const controller = new AbortController()
    let finish = begin(recording ? 'recording' : 'uploading')
    const current = () => !controller.signal.aborted && scope()

    const releaseMic = () => {
      if (owner === job) {
        owner = null
        setVoiceRecording(false)
      }
    }

    const job: Operation = {
      recording,
      stop: () => job.cancel(),
      cancel() {
        if (pending.current !== job) {
          return
        }

        pending.current = null
        controller.abort()
        releaseMic()
        finish()
        setPhase(null)
      }
    }

    pending.current = job
    setPhase(recording ? 'recording' : 'uploading')

    try {
      let clip: Clip

      if (recording) {
        owner = job
        setVoiceRecording(true)
        clip = await record(source, job, controller.signal)

        if (!current()) {
          return
        }

        releaseMic()
        job.recording = false
        const done = finish
        finish = begin('uploading')
        done()
        setPhase('uploading')
      } else {
        clip = source
      }

      if (!clip.blob.size) {
        throw new Error(getStrings().voice.emptyAudio)
      }

      await deliver(clip, session, current)
    } catch (error) {
      if (current()) {
        log.warn('voice-recorder', 'Audio input failed', error)
        failure(error, job.recording ? 'recording' : 'uploading')
      }
    } finally {
      job.cancel()
    }
  }

  function stop() {
    if (pending.current?.recording) {
      pending.current.stop()
    }
  }

  return {
    busy: phase !== null,
    recording: phase === 'recording',
    uploading: phase === 'uploading',
    start,
    stop,
    cancel
  }
}
