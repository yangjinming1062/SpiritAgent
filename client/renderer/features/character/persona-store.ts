import { atom } from 'nanostores'

import { captureAuthScope } from '@/shared/lib/authed-api'
import { log } from '@/shared/lib/log'
import { authedResource } from '@/shared/lib/resource-request'
import { registerStorageClearHandler } from '@/shared/lib/storage'
import type { PersonaResponse } from '@protocol'

import type { PersonaPayload } from './persona'

export const $persona = atom<PersonaPayload | null>(null)
export const $companionMood = atom<string | null>(null)
let requestGeneration = 0
let moodRevision = 0

export function setCompanionMood(mood: string | null): void {
  moodRevision++
  $companionMood.set(mood?.trim() || null)
}

function resetPersona(): void {
  requestGeneration += 1
  $persona.set(null)
  setCompanionMood(null)
}

registerStorageClearHandler(resetPersona)

export function applyPersonaResponse(response: PersonaResponse): void {
  requestGeneration += 1

  if (!response.is_complete) {
    $persona.set(null)

    return
  }

  const parsed = response.definition_json

  $persona.set({
    biological_type: parsed.biological_type ?? '',
    gender: parsed.gender,
    age: parsed.age,
    occupation: parsed.occupation,
    background: parsed.background,
    name: parsed.name ?? '',
    personality: parsed.personality ?? '',
    relationship: parsed.relationship,
    speaking_style: parsed.speaking_style ?? ''
  })
}

export async function hydratePersona(): Promise<{ ok: boolean; error?: unknown }> {
  const isCurrent = captureAuthScope()

  if (!isCurrent) {
    return { ok: false }
  }

  const generation = ++requestGeneration
  const readMoodRevision = moodRevision

  const result = await authedResource('companion.get_persona')

  if (!isCurrent() || generation !== requestGeneration) {
    return { ok: false }
  }

  if (!result.ok) {
    if (result.reason === 'unauth') {
      return { ok: false }
    }

    log.warn('persona', 'Could not refresh persona', result.error)

    return { error: result.error, ok: false }
  }

  if (!result.value) {
    return { ok: false }
  }

  applyPersonaResponse(result.value)

  if (readMoodRevision === moodRevision) {
    setCompanionMood(result.value.is_complete ? result.value.current_mood : null)
  }

  return { ok: true }
}
