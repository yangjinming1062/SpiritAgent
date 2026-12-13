import { useCallback, useEffect, useState } from 'react'

import {
  applyServerCompanionVoiceId,
  type OnboardingAnswers,
  setCompanionVoiceId,
  setResponsePreference
} from '@/features/character'
import { stopSpeaking } from '@/features/speech'
import { useLatestRef } from '@/shared/hooks/use-latest-ref'
import { log } from '@/shared/lib/log'
import { $gatewayState } from '@/shared/store/gateway'
import { useStrings } from '@/shared/strings'

import { BackgroundPage } from './background-page'
import { EnvironmentPage } from './environment-page'
import { DraggableDialog, ONBOARDING_PRIMARY_BUTTON, OnboardingProgress } from './onboarding-components'
import { OnboardingDraft, type OnboardingPersonaConflict, saveOnboardingField } from './onboarding-draft'
import { PortraitPages } from './portrait-pages'
import { onboardingProfileDraft } from './profile-draft'
import { ProfilePage } from './profile-page'
import { QuestionPage } from './question-page'
import { type Phase, previousStep, QUESTIONS } from './stage'
import { useOnboardingAction } from './use-onboarding-action'
import { useOnboardingPortrait } from './use-onboarding-portrait'
import { VoicePage } from './voice-page'

export function OnboardingFlow({ onCompleted }: { onCompleted: () => void }): React.JSX.Element {
  const strings = useStrings()
  const t = strings.onboarding
  const [draft] = useState(() => new OnboardingDraft())
  const begin = useCallback(() => draft.captureOperation(), [draft])
  const [phase, setPhase] = useState<Phase | null>(null)
  const [answers, setAnswers] = useState<OnboardingAnswers>({})
  const [conflict, setConflict] = useState<OnboardingPersonaConflict | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const { busy, error, setError, run } = useOnboardingAction()
  const portrait = useOnboardingPortrait(begin, setPhase)
  const portraitRef = useLatestRef(portrait)

  const finish = useLatestRef(() => {
    onboardingProfileDraft.reset()
    portrait.updateRefImage(null)
    onCompleted()
  })

  useEffect(() => {
    draft.start()

    return () => {
      draft.dispose()
      stopSpeaking()
    }
  }, [draft])

  const retry = useCallback(() => {
    setFailed(false)
    setAttempt(value => value + 1)
  }, [])

  useEffect(() => {
    if (failed) {
      return $gatewayState.listen(state => {
        if (state === 'open') {
          retry()
        }
      })
    }
  }, [failed, retry])

  useEffect(() => {
    if (phase) {
      return
    }

    let cancelled = false
    const mounted = begin()
    const live = () => !cancelled && mounted()

    async function restore() {
      const [state] = await Promise.all([draft.readResumeState(live), portraitRef.current.restoreReference(live)])

      if (!live() || !state) {
        return
      }

      if (state.complete) {
        finish.current()

        return
      }

      const next = state.next_field

      const restored =
        next === 'portrait' || next === 'fullbody-reference'
          ? await portraitRef.current.restorePortrait(next, live)
          : next

      if (live()) {
        setAnswers(state.answers)
        setPhase(restored)
      }
    }

    void restore().catch(cause => {
      if (live()) {
        log.warn('onboarding', 'Resume failed', cause)
        setFailed(true)
      }
    })

    return () => {
      cancelled = true
    }
  }, [attempt, begin, draft, finish, phase, portraitRef])

  const question = phase === 'voice-description' ? 'voice' : QUESTIONS.find(key => key === phase)
  const previous = phase && previousStep(phase, portrait.direct)

  const back = () => {
    setError('')

    if (previous) {
      setPhase(previous)
    }
  }

  function saveCharacter(skip: boolean) {
    if (conflict) {
      return
    }

    const next = skip
      ? { name: answers.name, biological_type: answers.biological_type, speaking_style: answers.speaking_style }
      : answers

    setAnswers(next)
    void run(async live => {
      const failure = await draft.saveCharacter(next)

      if (!live()) {
        return
      }

      if (failure) {
        setError(failure)
        setConflict(draft.personaConflict())
      } else {
        setPhase('portrait')
      }
    })
  }

  async function confirmVoice(
    voiceId: string | null,
    label = '',
    serverConfirmed = false,
    selectionCurrent = () => true
  ) {
    if (voiceId === '' || !selectionCurrent()) {
      return false
    }

    let confirmed = false
    await run(async live => {
      const current = () => live() && selectionCurrent()
      const choice = voiceId ? label || voiceId : 'true'
      const saved = await saveOnboardingField(voiceId ? 'voice' : 'voice_setup_skipped', choice, current)

      if (!current()) {
        return
      }

      if (!voiceId) {
        setCompanionVoiceId('')
        setResponsePreference('text')
      } else if (serverConfirmed) {
        await applyServerCompanionVoiceId(voiceId)
      } else {
        setCompanionVoiceId(voiceId)
      }

      if (!current()) {
        return
      }

      confirmed = true

      if (saved.complete) {
        finish.current()
      } else {
        setAnswers(saved.answers)
        setPhase(saved.next_field)
      }
    })

    return confirmed
  }

  const progress =
    phase === 'user_profile'
      ? 4
      : phase === 'environment'
        ? 3
        : phase === 'voice' || phase === 'voice-description'
          ? 2
          : !phase || question || phase === 'background'
            ? 0
            : 1

  return (
    <div className="fixed inset-0 z-50 pointer-events-none">
      <DraggableDialog>
        <OnboardingProgress step={progress} />
        {!phase &&
          (failed ? (
            <div className="py-2 text-center">
              <p className="text-sm text-body" role="alert">
                {t.resumeFailed}
              </p>
              <button className={`mt-3 ${ONBOARDING_PRIMARY_BUTTON}`} onClick={retry} type="button">
                {strings.common.retry}
              </button>
            </div>
          ) : (
            <p className="py-2 text-center text-sm text-body" role="status">
              {attempt ? t.retrying : strings.common.loading}
            </p>
          ))}
        {question && (
          <QuestionPage
            initial={answers[question] ?? ''}
            key={question}
            onAdvance={value => {
              setAnswers({ ...answers, [question]: value })

              if (question === 'voice') {
                setPhase('voice')
              } else {
                void draft.submit(question, value ?? null)
                setPhase(QUESTIONS[QUESTIONS.indexOf(question) + 1] ?? 'background')
              }
            }}
            onBack={
              previous
                ? value => {
                    setAnswers({ ...answers, [question]: value })
                    back()
                  }
                : undefined
            }
            question={question}
          />
        )}
        {phase === 'background' && (
          <BackgroundPage
            answers={answers}
            busy={busy}
            conflict={conflict}
            hint={error}
            onBack={back}
            onBlur={key => void draft.submit(key, answers[key] || null)}
            onChange={(key, value) => {
              setAnswers(previous => ({ ...previous, [key]: value }))
              setError('')
            }}
            onContinue={saveCharacter}
            onReviewConflict={() => {
              draft.reviewPersonaConflict()
              setConflict(null)
              setError('')
            }}
          />
        )}
        {phase && (
          <PortraitPages
            name={answers.name}
            onBack={back}
            onContinue={() => setPhase('voice')}
            phase={phase}
            portrait={portrait}
          />
        )}
        {phase === 'voice' && (
          <VoicePage
            confirming={busy}
            error={error}
            onContinueText={() => void confirmVoice(null)}
            onDescribe={() => {
              setError('')
              setPhase('voice-description')
            }}
            onVoiceSelected={confirmVoice}
            preference={answers.voice}
          />
        )}
        {phase === 'environment' && (
          <EnvironmentPage
            onBack={back}
            onContinue={complete => (complete ? finish.current() : setPhase('user_profile'))}
          />
        )}
        {phase === 'user_profile' && <ProfilePage onBack={back} onCompleted={() => finish.current()} />}
      </DraggableDialog>
    </div>
  )
}
