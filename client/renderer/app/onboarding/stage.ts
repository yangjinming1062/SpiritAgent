import type { ApiSchemas } from '../../../../shared/api.generated'
import { isRecord } from '../../../../shared/is-record'

export const QUESTIONS = ['name', 'biological_type', 'speaking_style'] as const
export type Question = (typeof QUESTIONS)[number] | 'voice'

const AFTER_PERSONA = ['portrait', 'fullbody-reference', 'voice', 'environment', 'user_profile'] as const
type Step = (typeof QUESTIONS)[number] | 'background' | (typeof AFTER_PERSONA)[number]
export type Phase = Step | 'hatching' | 'portrait-avatar' | 'voice-description'
export type OnboardingState = ApiSchemas['OnboardingStateResponse'] &
  ({ complete: true; next_field: null } | { complete: false; next_field: Step })

export function validOnboardingState(raw: unknown): raw is OnboardingState {
  if (
    !isRecord(raw) ||
    !isRecord(raw.answers) ||
    !Object.values(raw.answers).every(value => typeof value === 'string' && value.trim() && !value.includes('\0')) ||
    (raw.answers.voice_setup_skipped !== undefined &&
      (raw.answers.voice_setup_skipped !== 'true' || !!raw.answers.voice)) ||
    (raw.answers.environment_skipped !== undefined && raw.answers.environment_skipped !== 'true') ||
    typeof raw.complete !== 'boolean' ||
    typeof raw.persona_complete !== 'boolean' ||
    (raw.profile_outcome !== null && raw.profile_outcome !== 'saved' && raw.profile_outcome !== 'skipped')
  ) {
    return false
  }

  if (raw.complete) {
    return raw.next_field === null && raw.persona_complete && Object.keys(raw.answers).length === 0
  }

  const answers = raw.answers
  const missing = QUESTIONS.find(key => !answers[key])

  if (!raw.persona_complete) {
    return raw.next_field === (missing ?? 'background')
  }

  return !missing && AFTER_PERSONA.some(step => step === raw.next_field)
}

export function previousStep(phase: Phase, direct: boolean): Phase | null {
  switch (phase) {
    case 'biological_type':
      return 'name'

    case 'speaking_style':
      return 'biological_type'

    case 'background':
      return 'speaking_style'

    case 'portrait':
      return 'background'

    case 'portrait-avatar':
      return 'portrait'

    case 'fullbody-reference':
      return direct ? 'portrait' : 'portrait-avatar'

    case 'environment':
      return 'voice'

    case 'user_profile':
      return 'environment'

    default:
      return null
  }
}
