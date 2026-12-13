import { atom } from 'nanostores'

import { sharedAccountRead } from '@/shared/lib/authed-api'
import { log } from '@/shared/lib/log'
import { requestResource } from '@/shared/lib/resource-request'
import { registerStorageClearHandler } from '@/shared/lib/storage'
import type { PersonaResponse } from '@protocol'

import { isRecord } from '../../../../shared/is-record'

import type { PersonaPayload } from './persona'

export const $persona = atom<PersonaPayload | null>(null)

export function validPersonaResponse(response: PersonaResponse): boolean {
  const fields = response?.definition_json

  if (
    !isRecord(fields) ||
    !Object.values(fields).every(value => typeof value === 'string') ||
    typeof response.is_complete !== 'boolean' ||
    (response.is_complete &&
      ![fields.name, fields.biological_type, fields.speaking_style].every(value => value?.trim())) ||
    !Array.isArray(response.personality_tags) ||
    !response.personality_tags.every(value => typeof value === 'string') ||
    (response.current_mood !== null && typeof response.current_mood !== 'string')
  ) {
    return false
  }

  return true
}

export function applyPersonaResponse(response: PersonaResponse): boolean {
  if (!validPersonaResponse(response)) {
    return false
  }

  const fields = response.definition_json
  persona.invalidate()
  $persona.set(
    response.is_complete
      ? {
          biological_type: fields.biological_type,
          gender: fields.gender,
          age: fields.age,
          occupation: fields.occupation,
          background: fields.background,
          name: fields.name,
          personality: fields.personality,
          relationship: fields.relationship,
          speaking_style: fields.speaking_style
        }
      : null
  )

  return true
}

const persona = sharedAccountRead(async (current): Promise<{ ok: boolean; error?: unknown }> => {
  try {
    const value = await requestResource('companion.get_persona')

    if (!current()) {
      return { ok: false }
    }

    if (!applyPersonaResponse(value)) {
      throw new Error('Invalid persona response')
    }

    return { ok: true }
  } catch (error) {
    if (current()) {
      log.warn('persona', 'Could not refresh persona', error)
    }

    return { error, ok: false }
  }
})

export function hydratePersona(fresh = false) {
  if (fresh) {
    persona.invalidate()
  }

  return persona.read()
}

registerStorageClearHandler(() => {
  persona.invalidate()
  $persona.set(null)
})
