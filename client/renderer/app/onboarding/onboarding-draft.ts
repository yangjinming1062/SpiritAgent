import { assembleCharacterPersona, type OnboardingAnswers, validPersonaResponse } from '@/features/character'
import { captureAuthScope } from '@/shared/lib/authed-api'
import { backendDetailMessage, ipcErrorStatus, isUncertainMutationIpc } from '@/shared/lib/ipc-error'
import { log } from '@/shared/lib/log'
import { authedResource, requestResource } from '@/shared/lib/resource-request'
import { notify } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'
import { sleep } from '@runtime'

import type { ApiSchemas } from '../../../../shared/api.generated'

import { type OnboardingState, validOnboardingState } from './stage'

type PersonaRequest = ApiSchemas['PersonaUpdate']
export const ONBOARDING_PERSONA_FIELDS = [
  'name',
  'biological_type',
  'gender',
  'relationship',
  'personality',
  'speaking_style',
  'age',
  'occupation',
  'background'
] as const satisfies readonly (keyof NonNullable<PersonaRequest['expected_fields']>)[]
export type OnboardingPersonaConflict = Partial<Record<(typeof ONBOARDING_PERSONA_FIELDS)[number], string | null>>

type Field = keyof OnboardingAnswers | 'environment_complete'

export async function saveOnboardingField(
  field: Field,
  value: string | null,
  current: () => boolean
): Promise<OnboardingState> {
  const voice = field === 'voice' || field === 'voice_setup_skipped'
  const scene = field === 'environment_complete' || field === 'environment_skipped'

  const accepted = (state: unknown): state is OnboardingState => {
    if (!validOnboardingState(state)) {
      return false
    }

    if (state.complete) {
      return voice || scene
    }

    if (voice && state.next_field !== 'environment' && state.next_field !== 'user_profile') {
      return false
    }

    if (scene && state.next_field !== 'user_profile') {
      return false
    }

    return field === 'environment_complete' || (state.answers[field] ?? null) === value
  }

  const result = await authedResource('onboarding.patch_onboarding', { body: { field, value } })

  if (!result.ok && result.reason === 'err' && !isUncertainMutationIpc(result.error)) {
    throw result.error
  }

  // 选择默认环境可能已触发制作，回执丢失后只读回进度。完成后的进度不再包含答案。
  if (current()) {
    const saved =
      result.ok && accepted(result.value) ? result.value : await requestResource('onboarding.get_onboarding')

    if (current() && accepted(saved)) {
      if (!saved.complete || field === 'environment_complete') {
        return saved
      }

      const persona = await requestResource('companion.get_persona')

      if (
        current() &&
        validPersonaResponse(persona) &&
        persona.is_complete &&
        persona.definition_json[field] === value
      ) {
        return saved
      }
    }
  }

  throw new Error(getStrings().onboarding.saveFailed)
}

export class OnboardingDraft {
  private active = false
  private generation = 0
  private submissions: Promise<OnboardingState | null> = Promise.resolve(null)
  private readonly pending = new Map<keyof OnboardingAnswers, string | null>()
  private warned = false
  private personaBase: Record<string, string> | null = null
  private conflictingPersona: Record<string, string> | null = null

  personaConflict(): OnboardingPersonaConflict | null {
    if (!this.conflictingPersona || !this.personaBase) {
      return null
    }

    const changed: OnboardingPersonaConflict = {}

    for (const key of ONBOARDING_PERSONA_FIELDS) {
      if ((this.conflictingPersona[key] || null) !== (this.personaBase[key] || null)) {
        changed[key] = this.conflictingPersona[key] || null
      }
    }

    return changed
  }

  reviewPersonaConflict(): void {
    if (this.conflictingPersona) {
      this.personaBase = this.conflictingPersona
      this.conflictingPersona = null
    }
  }

  start(): void {
    this.active = true
    this.submissions = Promise.resolve(null)
    this.pending.clear()
    this.warned = false
    this.generation += 1
    this.personaBase = null
    this.conflictingPersona = null
  }

  dispose(): void {
    this.active = false
    this.generation += 1
  }

  captureOperation(): () => boolean {
    const generation = this.generation
    const scope = captureAuthScope()

    return () => this.active && this.generation === generation && Boolean(scope?.())
  }

  submit(field: keyof OnboardingAnswers, value: string | null): Promise<OnboardingState | null> {
    const next = value?.trim() || null

    if (this.personaBase || this.pending.get(field) === next) {
      return this.submissions
    }

    const empty = !this.pending.size
    this.pending.set(field, next)
    const current = this.captureOperation()

    if (empty) {
      this.submissions = this.submissions.then(async saved => {
        // 失焦与下一步可能连续提交。只发送各字段尚未保存的最新值。
        while (current()) {
          const first = this.pending.entries().next()

          if (first.done) {
            break
          }

          const [key, value] = first.value

          if (!saved || (saved.answers[key] ?? null) !== value) {
            try {
              saved = await saveOnboardingField(key, value, current)
            } catch (error) {
              if (!current()) {
                return null
              }

              saved = null
              log.warn('onboarding', 'Draft save failed', error)

              if (!this.warned) {
                this.warned = true
                notify({ kind: 'warning', message: getStrings().onboarding.draftSaveFailed, durationMs: 10000 })
              }
            }
          }

          if (current() && this.pending.get(key) === value) {
            this.pending.delete(key)
          }
        }

        return saved
      })
    }

    return this.submissions
  }

  async readResumeState(isCurrent: () => boolean): Promise<OnboardingState | null> {
    const state = await requestResource('onboarding.get_onboarding')

    if (!isCurrent()) {
      return null
    }

    if (!validOnboardingState(state)) {
      throw new Error('Invalid onboarding state')
    }

    this.personaBase = state.persona_complete ? state.answers : null
    this.conflictingPersona = null
    this.submissions = Promise.resolve(state)

    return state
  }

  async saveCharacter(answers: OnboardingAnswers): Promise<string | null> {
    const isCurrent = this.captureOperation()
    await this.submissions

    try {
      const payload = assembleCharacterPersona(answers)

      for (let attempt = 0; attempt < 3 && isCurrent(); attempt++) {
        if (await this.savePersona(payload, isCurrent)) {
          return null
        }

        if (attempt < 2 && isCurrent()) {
          await sleep(700)
        }
      }

      return getStrings().onboarding.personaSaveFailed
    } catch (error) {
      if (isCurrent()) {
        log.warn('onboarding', 'character persona save rejected', error)
      }

      return backendDetailMessage(error, getStrings().onboarding.personaSaveFailed)
    }
  }

  private async savePersona(
    payload: ReturnType<typeof assembleCharacterPersona>,
    isCurrent: () => boolean
  ): Promise<boolean> {
    if (!isCurrent()) {
      return false
    }

    const body: PersonaRequest = { definition_json: { ...payload } }

    if (this.personaBase) {
      body.definition_json = {}
      body.expected_fields = {}

      for (const key of ONBOARDING_PERSONA_FIELDS) {
        const value = payload[key] || null
        const original = this.personaBase[key] || null

        if (value !== original) {
          body.definition_json[key] = value
          body.expected_fields[key] = original
        }
      }

      if (Object.keys(body.definition_json).length === 0) {
        return true
      }
    }

    const result = await authedResource('companion.put_persona', { body })

    if (!isCurrent() || (!result.ok && result.reason === 'unauth')) {
      return false
    }

    const matches = (response: ApiSchemas['PersonaResponse']) =>
      validPersonaResponse(response) &&
      response.is_complete &&
      Object.entries(body.definition_json).every(
        ([key, value]) => (response.definition_json[key] || null) === (value || null)
      )

    if (result.ok && result.value && matches(result.value)) {
      this.recordPersonaSave(body, result.value)

      return true
    }

    const latest = await authedResource('companion.get_persona')

    if (!isCurrent()) {
      return false
    }

    if (latest.ok && latest.value && validPersonaResponse(latest.value) && latest.value.is_complete) {
      if (matches(latest.value)) {
        this.recordPersonaSave(body, latest.value)

        return true
      }

      if (!result.ok && ipcErrorStatus(result.error) === 409) {
        this.conflictingPersona = latest.value.definition_json
        this.personaBase ??= {}
      }
    }

    if (result.ok) {
      throw new Error(getStrings().onboarding.personaSaveFailed)
    }

    if (!isUncertainMutationIpc(result.error)) {
      throw result.error
    }

    log.warn('onboarding', 'persona save failed', result.error)

    return false
  }

  private recordPersonaSave(body: PersonaRequest, response: ApiSchemas['PersonaResponse']): void {
    const base = { ...this.personaBase }

    for (const key of ONBOARDING_PERSONA_FIELDS) {
      if (key in body.definition_json) {
        base[key] = response.definition_json[key] || ''
      }
    }

    this.conflictingPersona = null
    this.personaBase = base
  }
}
