export interface PersonaPayload {
  name: string
  personality?: string
  speaking_style: string
  age?: string
  occupation?: string
  background?: string
  relationship?: string
  biological_type: string
  gender?: string
}

export const MAX_IMAGE_DESCRIPTION = 500
export const MAX_USER_TEXT = 2000

export type OnboardingAnswers = Partial<PersonaPayload> & {
  voice?: string
  voice_setup_skipped?: string
  environment_skipped?: string
}

export function assembleCharacterPersona(answers: OnboardingAnswers): PersonaPayload {
  const payload: PersonaPayload = {
    name: answers.name?.trim() ?? '',
    biological_type: answers.biological_type?.trim() ?? '',
    speaking_style: answers.speaking_style?.trim() ?? ''
  }

  for (const key of ['personality', 'gender', 'relationship', 'age', 'occupation', 'background'] as const) {
    const value = answers[key]?.trim()

    if (value) {
      payload[key] = value
    }
  }

  return payload
}
