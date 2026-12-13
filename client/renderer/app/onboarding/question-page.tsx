import { type ChangeEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from 'react'

import { cn } from '@/shared/lib/utils'
import { useStrings } from '@/shared/strings'
import { BTN_GHOST, Chip, CreationActionBar, CreationWorkspace, INPUT_CLASS } from '@/ui'

import { submitOnEnter } from './keyboard'
import { ONBOARDING_PRIMARY_BUTTON } from './onboarding-components'
import styles from './onboarding.module.css'
import { type Question, QUESTIONS } from './stage'

export function QuestionPage({
  question,
  initial,
  onBack,
  onAdvance
}: {
  question: Question
  initial: string
  onBack?: (input: string) => void
  onAdvance: (input: string | undefined) => void
}): React.JSX.Element {
  const t = useStrings().onboarding
  const id = useId()
  const [input, setInput] = useState(initial)
  const [hint, setHint] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const presetValues = question === 'name' ? [] : t.presets[question]
  const qIndex = question === 'voice' ? 0 : QUESTIONS.indexOf(question)
  const questionCount = question === 'voice' ? 1 : QUESTIONS.length
  const nextLabel = question === 'voice' ? t.nextVoice : qIndex === questionCount - 1 ? t.nextConfirm : t.next
  const field = t.fields[question]
  const required = question !== 'voice'
  const species = question === 'biological_type'
  const focusInput = () => (textareaRef.current ?? inputRef.current)?.focus({ preventScroll: true })

  useEffect(focusInput, [])

  const onSend = () => {
    if (required && !input.trim()) {
      setHint(t.requiredField(field.label))
      focusInput()

      return
    }

    onAdvance(input.trim() || undefined)
  }

  const props = {
    'aria-describedby': [hint && `${id}-error`, species && `${id}-locked`].filter(Boolean).join(' ') || undefined,
    'aria-invalid': Boolean(hint),
    'aria-labelledby': `${id}-title`,
    'aria-required': required,
    className: cn(INPUT_CLASS, 'text-sm'),
    maxLength: 500,
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      setInput(event.target.value)
      setHint('')
    },
    onKeyDown: (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => submitOnEnter(event, onSend),
    placeholder: field.placeholder,
    value: input
  }

  return (
    <CreationWorkspace
      className={styles.questionWorkspace}
      footer={
        <CreationActionBar>
          <div className={styles.navigation}>
            {onBack && (
              <button className={BTN_GHOST} onClick={() => onBack(input)} type="button">
                {t.previousQuestion}
              </button>
            )}
            <div className={styles.forward}>
              {!required && (
                <button className={BTN_GHOST} onClick={() => onAdvance(undefined)} type="button">
                  {t.skip}
                </button>
              )}
              <button
                className={ONBOARDING_PRIMARY_BUTTON}
                disabled={Boolean(required && !input.trim())}
                onClick={onSend}
                type="button"
              >
                {nextLabel}
              </button>
            </div>
          </div>
        </CreationActionBar>
      }
    >
      <div className={styles.question}>
        <div>
          <div className={styles.questionMeta}>
            <span>{t.questionProgress(qIndex + 1, questionCount)}</span>
          </div>
          <h2 className={styles.questionTitle} id={`${id}-title`}>
            {field.label}
          </h2>
        </div>
        <div className={styles.answer}>
          {presetValues.length > 0 && (
            <div className={styles.options}>
              {presetValues.map(p => (
                <Chip
                  active={input === p}
                  key={p}
                  label={p}
                  onClick={() => {
                    setInput(p)
                    setHint('')
                    focusInput()
                  }}
                />
              ))}
            </div>
          )}
          {species && (
            <p className="text-xs leading-relaxed text-body" id={`${id}-locked`}>
              {t.lockedHint(field.label)}
            </p>
          )}
          {question === 'speaking_style' ? (
            <textarea {...props} ref={textareaRef} rows={3} />
          ) : (
            <input {...props} ref={inputRef} />
          )}
          {hint && (
            <p className="text-xs text-danger-fg" id={`${id}-error`} role="alert">
              {hint}
            </p>
          )}
        </div>
      </div>
    </CreationWorkspace>
  )
}
