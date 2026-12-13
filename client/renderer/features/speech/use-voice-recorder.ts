import { useLayoutEffect } from 'react'

import type { ConversationViewController } from '@/features/conversation'
import { blobToDataUrl } from '@/shared/lib/blob-data-url'
import { mediaApi } from '@/shared/platform/desktop'
import { useRecordingLimit } from '@/shared/spiritagent'
import { notify, notifyError } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'
import { errorMessage } from '@runtime'

import { CHAT_AUDIO_CONSTRAINTS } from './audio-constraints'
import { useAudioCapture } from './use-audio-capture'

export function useVoiceRecorder({
  runtime,
  eligible,
  isReadOnlySession,
  beginInputActivity
}: {
  runtime: ConversationViewController
  eligible: boolean
  isReadOnlySession: boolean
  beginInputActivity: (activity: 'recording' | 'uploading') => () => void
}) {
  const limit = useRecordingLimit(eligible && !isReadOnlySession)

  const capture = useAudioCapture(eligible && !isReadOnlySession, beginInputActivity, (error, phase) => {
    const t = getStrings().chat

    if (phase === 'recording' || /busy|backpressure|rate limit/i.test(errorMessage(error))) {
      notify({ kind: 'error', message: phase === 'recording' ? t.voiceInput.micUnavailable : t.voiceInput.busy })
    } else {
      notifyError(error, t.sendFailed)
    }
  })

  const { cancel, recording, uploading } = capture
  useLayoutEffect(() => cancel, [runtime, cancel])

  function start() {
    if (!runtime.isCurrent() || runtime.$pendingQuote.get()) {
      return
    }

    if (limit.failed) {
      const t = getStrings()
      notify({
        kind: 'warning',
        message: t.settings.interaction.recordingLoadFailed,
        action: { label: t.common.retry, onClick: limit.retry }
      })
    }

    const quote = runtime.$quote.get()
    void capture.start(
      { audio: CHAT_AUDIO_CONSTRAINTS, seconds: limit.seconds },
      async ({ blob, filename }, authSessionId, current) => {
        const sessionId = runtime.requireSessionId()

        if (!current() || !runtime.isCurrent()) {
          return
        }

        const dataUrl = await blobToDataUrl(blob)

        if (!current() || !runtime.isCurrent()) {
          return
        }

        const { url } = await mediaApi().media.uploadAudio({ authSessionId, sessionId, dataUrl, filename })

        if (current() && runtime.isCurrent()) {
          runtime.enqueueDraftMessage({ text: '', attachments: [{ type: 'audio', url }] }, quote)
        }
      }
    )
  }

  return { recording, uploadingVoice: uploading, start, stop: capture.stop, cancel }
}
