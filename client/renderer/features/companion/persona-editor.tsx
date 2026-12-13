import type React from 'react'

import { cn } from '@/shared/lib/utils'
import { useStrings } from '@/shared/strings'
import { Chip, FIELD_LABEL, INPUT_CLASS } from '@/ui'
import type { PersonaEditableField } from '@protocol'

import {
  fieldMaxLength,
  isMultilineField,
  PERSONA_GROUPS,
  type PersonaFieldErrors,
  personaFieldMeta,
  personaGroupTitle,
  type PersonaValues,
  REQUIRED_FIELDS
} from './persona-groups'
import styles from './persona-page.module.css'

export function PersonaEditor({
  disabled,
  errors,
  onChange,
  values
}: {
  disabled: boolean
  errors: PersonaFieldErrors
  onChange: (key: PersonaEditableField, value: string) => void
  values: PersonaValues
}): React.JSX.Element {
  const strings = useStrings()
  const t = strings.settings.persona
  const meta = personaFieldMeta(t)

  const field = (key: PersonaEditableField): React.JSX.Element => {
    const { label, placeholder } = meta[key]
    const id = `persona-field-${key}`

    const presets =
      key === 'relationship' || key === 'personality' || key === 'speaking_style'
        ? strings.onboarding.presets[key]
        : undefined

    const error = errors[key]
    const multiline = isMultilineField(key)

    const inputProps = {
      'aria-describedby': error ? `${id}-error` : undefined,
      'aria-invalid': Boolean(error),
      'aria-required': REQUIRED_FIELDS.includes(key),
      className: cn(INPUT_CLASS, styles.input),
      id,
      maxLength: fieldMaxLength(key),
      onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => onChange(key, event.target.value),
      placeholder,
      value: values[key]
    }

    return (
      <div className={cn(styles.field, multiline && styles.longField)} key={key}>
        <label className={cn(FIELD_LABEL, styles.fieldLabel)} htmlFor={id}>
          {label}
        </label>
        {multiline ? <textarea {...inputProps} rows={4} /> : <input {...inputProps} type="text" />}
        {error ? (
          <p className={styles.fieldError} id={`${id}-error`}>
            {error}
          </p>
        ) : null}
        {presets ? (
          <div className={styles.presets}>
            {presets.map(value => (
              <Chip active={values[key] === value} key={value} label={value} onClick={() => onChange(key, value)} />
            ))}
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <fieldset className={styles.editor} disabled={disabled}>
      {field('name')}
      {PERSONA_GROUPS.map(group => (
        <section className={styles.editorGroup} key={group.id}>
          <h2>{personaGroupTitle(t, group.id)}</h2>
          <div className={styles.editorFields}>{group.fields.map(field)}</div>
        </section>
      ))}
    </fieldset>
  )
}

export function PersonaReadout({ values }: { values: PersonaValues }): React.JSX.Element {
  const strings = useStrings()
  const t = strings.settings.persona
  const meta = personaFieldMeta(t)

  return (
    <div className={styles.readout}>
      {PERSONA_GROUPS.map(group => {
        const fields = group.fields.filter(key => key !== 'relationship' && Boolean(values[key].trim()))

        return fields.length > 0 ? (
          <section className={styles.readoutGroup} key={group.id}>
            <h2>{personaGroupTitle(t, group.id)}</h2>
            <dl>
              {fields.map(key => (
                <div className={styles.readoutRow} key={key}>
                  <dt>{meta[key].label}</dt>
                  <dd>{values[key].trim()}</dd>
                </div>
              ))}
            </dl>
          </section>
        ) : null
      })}
    </div>
  )
}
