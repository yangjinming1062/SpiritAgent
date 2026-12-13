import { useStore } from '@nanostores/react'
import { useState } from 'react'

import { beginConversationInputActivity } from '@/features/conversation'
import { useAudioCapture } from '@/features/speech'
import { blobToDataUrl } from '@/shared/lib/blob-data-url'
import { failureText } from '@/shared/lib/ipc-error'
import { mediaApi } from '@/shared/platform/desktop'
import { useStrings } from '@/shared/strings'
import type { VoiceSampleUploadResult } from '@ipc/contracts'

import { $voiceCreation, setVoiceCreationSample } from './voice-creation-store'

export type VoiceSample = VoiceSampleUploadResult

const MAX_SAMPLE_BYTES = 24 * 1024 * 1024

export function useVoiceSample(active: boolean) {
  const t = useStrings().voice
  const sample = useStore($voiceCreation).sample
  const [error, setError] = useState<string | null>(null)

  const capture = useAudioCapture(active, beginConversationInputActivity, (failure, phase) => {
    setError(phase === 'recording' ? t.micUnavailable : failureText(failure, t.uploadFailed))
  })

  async function submit(
    { blob, filename }: { blob: Blob; filename: string },
    authSessionId: string,
    current: () => boolean
  ) {
    if (blob.size > MAX_SAMPLE_BYTES) {
      throw new Error(t.audioTooLarge)
    }

    const dataUrl = await blobToDataUrl(blob)

    if (!current()) {
      return
    }

    const result = await mediaApi().media.uploadVoiceSample({ authSessionId, dataUrl, filename })

    if (current()) {
      setVoiceCreationSample(result)
    }
  }

  function start() {
    setError(null)

    return capture.start({ audio: true, seconds: 60 }, submit)
  }

  function upload(blob: Blob, filename: string) {
    capture.cancel()
    setError(null)

    return capture.start({ blob, filename }, submit)
  }

  return {
    sample,
    recording: capture.recording,
    busy: capture.busy,
    error,
    start,
    stop: capture.stop,
    upload,
    clearError: () => setError(null)
  }
}
