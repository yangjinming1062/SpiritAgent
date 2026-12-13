import { log } from '@/shared/lib/log'
import { mediaBlob } from '@/shared/lib/media-object-url'
import { mediaApi } from '@/shared/platform/desktop'
import { presentationPorts } from '@/shared/presentation-ports'
import { currentAuthSessionId } from '@/shared/store/auth'

import {
  audioBlocked,
  type AudioPlaybackResult,
  beginAudioRequest,
  playDataUrl,
  stopAudio,
  waitForAudio
} from './audio-track'
import { speechText } from './speech-text'

export { stopAudio as stopSpeaking } from './audio-track'

async function synth(text: string, voice: string, persist: boolean, signal: AbortSignal): Promise<AudioPlaybackResult> {
  const authSessionId = currentAuthSessionId()

  if (!authSessionId || signal.aborted || audioBlocked()) {
    return 'interrupted'
  }

  const spokenText = speechText(text)

  if (!spokenText) {
    return 'interrupted'
  }

  const owner = beginAudioRequest(signal)
  const requestId = crypto.randomUUID()
  let url: string

  try {
    const { media } = mediaApi()
    const request = media.tts({ authSessionId, requestId, text: spokenText, voice, persist })

    const clip = await waitForAudio(request, owner, () => {
      void media.cancelTts(requestId).catch(error => log.warn('tts', 'Cancellation failed', error))
    })

    if (owner.aborted || currentAuthSessionId() !== authSessionId) {
      return 'interrupted'
    }

    if (!(clip?.bytes instanceof Uint8Array) || !clip.bytes.length || !clip.mime.startsWith('audio/')) {
      throw new Error('Missing synthesized audio')
    }

    url = URL.createObjectURL(mediaBlob(clip))
  } catch (error) {
    if (owner.aborted || currentAuthSessionId() !== authSessionId) {
      return 'interrupted'
    }

    stopAudio()
    log.warn('tts', 'Synthesis failed', error)

    return 'media-error'
  }

  try {
    return await playDataUrl(url, { signal })
  } finally {
    URL.revokeObjectURL(url)
  }
}

export async function speak(text: string, signal: AbortSignal): Promise<boolean> {
  return (await synth(text, presentationPorts().$companionVoiceId.get(), false, signal)) === 'completed'
}

export function playVoiceSample(text: string, voice: string, signal: AbortSignal) {
  return synth(text, voice, true, signal)
}
