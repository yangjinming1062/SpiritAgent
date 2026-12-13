import { atom } from 'nanostores'

import { sharedAccountRead } from '@/shared/lib/authed-api'
import { log } from '@/shared/lib/log'
import { requestResource } from '@/shared/lib/resource-request'
import { getStrings } from '@/shared/strings'

import type { ApiSchemas } from '../../../../shared/api.generated'

export type VoiceCatalog = ApiSchemas['VoicesListResponse']
type VoiceOption = ApiSchemas['VoiceEntry']
export type VoiceDesignPreview = Pick<
  ApiSchemas['VoicePreviewResponse'],
  'candidate_id' | 'voice_id' | 'expected_version' | 'kind' | 'prompt'
> & {
  trialAudioDataUrl: string
}

export function voiceSelectionId(voice: VoiceOption) {
  return `${voice.provider}:${voice.id}`
}

const nonblank = (value: unknown) => typeof value === 'string' && Boolean(value.trim())

function validVoice(voice: VoiceOption) {
  return (
    nonblank(voice?.id) &&
    nonblank(voice.provider) &&
    nonblank(voice.label) &&
    typeof voice.gender === 'string' &&
    typeof voice.language === 'string' &&
    Array.isArray(voice.tags) &&
    voice.tags.every(tag => typeof tag === 'string')
  )
}

function validCandidate(voice: ApiSchemas['VoicePreviewResponse'] | ApiSchemas['CustomVoiceSummary']) {
  return (
    (voice?.kind === 'design' || voice?.kind === 'clone') &&
    nonblank(voice.provider) &&
    typeof voice.candidate_id === 'string' &&
    /^[a-f0-9]{32}$/.test(voice.candidate_id) &&
    voice.voice_id === `${voice.provider}:custom:profile:${voice.candidate_id}` &&
    typeof voice.prompt === 'string'
  )
}

function validCatalog(data: VoiceCatalog) {
  return (
    Array.isArray(data?.providers) &&
    data.providers.every(nonblank) &&
    Array.isArray(data.voices) &&
    data.voices.every(voice => validVoice(voice) && data.providers.includes(voice.provider)) &&
    new Set(data.voices.map(voiceSelectionId)).size === data.voices.length &&
    typeof data.supports_voice_clone === 'boolean' &&
    typeof data.supports_voice_design === 'boolean' &&
    typeof data.supports_voice_prompt_generation === 'boolean' &&
    typeof data.voice_design_guide === 'string' &&
    Array.isArray(data.custom_voices) &&
    data.custom_voices.every(
      voice =>
        validCandidate(voice) &&
        typeof voice.available === 'boolean' &&
        typeof voice.preview_audio_url === 'string' &&
        (voice.reference_audio_url === null || typeof voice.reference_audio_url === 'string') &&
        Number.isSafeInteger(voice.version) &&
        voice.version > 0
    ) &&
    new Set(data.custom_voices.map(voice => voice.kind)).size === data.custom_voices.length
  )
}

export const $voiceCatalogRevision = atom(0)

// 语言只筛选列表。当前音色可能选自其他语言，不能用局部目录判断失效。
const catalogRead = sharedAccountRead(async current => {
  try {
    const catalog = await requestResource('voices.list_voices')

    if (!validCatalog(catalog)) {
      throw new Error('Invalid voice catalogue')
    }

    return current() ? catalog : null
  } catch (error) {
    if (current()) {
      log.warn('voice', 'Voice catalogue load failed', error)
    }

    return null
  }
})

export const fetchVoiceCatalog = catalogRead.read

export function invalidateVoiceCatalog(): void {
  catalogRead.invalidate()
  $voiceCatalogRevision.set($voiceCatalogRevision.get() + 1)
}

export async function checkVoiceValidity(id: string) {
  const catalog = await fetchVoiceCatalog()

  return (
    catalog &&
    (catalog.voices.some(voice => voiceSelectionId(voice) === id) ||
      catalog.custom_voices.some(voice => voice.voice_id === id && voice.available))
  )
}

export async function matchVoicePreference(preference: string, language: string) {
  try {
    const { voice, alternatives } = await requestResource('voices.post_voice_match', { body: { language, preference } })

    if ((voice !== null && !validVoice(voice)) || !Array.isArray(alternatives) || !alternatives.every(validVoice)) {
      throw new Error('Invalid voice recommendations')
    }

    return voice ? [voice, ...alternatives].map(voiceSelectionId) : []
  } catch (error) {
    log.warn('voice', 'Voice match failed', error)

    return null
  }
}

export async function createVoicePreview(
  body: ApiSchemas['VoiceDesignRequest'] | ApiSchemas['VoiceCloneRequest']
): Promise<VoiceDesignPreview> {
  const result = await requestResource('voices.post_voice_candidate', { body })
  const { candidate_id, voice_id, expected_version, kind, prompt, trial_audio_mime, trial_audio_base64 } = result

  if (
    !validCandidate(result) ||
    kind !== body.kind ||
    (body.kind === 'design' && prompt !== body.prompt.trim()) ||
    !Number.isSafeInteger(expected_version) ||
    expected_version < 0 ||
    typeof trial_audio_mime !== 'string' ||
    !/^audio\/[\w.+-]+$/i.test(trial_audio_mime) ||
    typeof trial_audio_base64 !== 'string' ||
    trial_audio_base64.length % 4 !== 0 ||
    !/^[a-zA-Z0-9+/]+={0,2}$/.test(trial_audio_base64)
  ) {
    throw new Error(getStrings().voice.designFailed)
  }

  return {
    candidate_id,
    voice_id,
    expected_version,
    kind,
    prompt,
    trialAudioDataUrl: `data:${trial_audio_mime};base64,${trial_audio_base64}`
  }
}

export function sampleLine(): string {
  return getStrings().voice.sampleLine
}
