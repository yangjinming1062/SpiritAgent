import { useStore } from '@nanostores/react'
import { atom } from 'nanostores'
import type React from 'react'
import { useId, useLayoutEffect, useRef, useState } from 'react'

import { $persona, applyPersonaResponse, hydratePersona } from '@/features/character'
import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { captureAuthScope } from '@/shared/lib/authed-api'
import { deepEqual } from '@/shared/lib/deep-equal'
import { failureText, ipcErrorStatus } from '@/shared/lib/ipc-error'
import { requestResource } from '@/shared/lib/resource-request'
import { cn } from '@/shared/lib/utils'
import { $auth } from '@/shared/store/auth'
import { notifyError } from '@/shared/store/notifications'
import { useStrings } from '@/shared/strings'
import { BTN_GHOST, BTN_PRIMARY, BTN_SUBTLE, CreationActionBar, CreationFeedback } from '@/ui'
import type { PersonaEditableField } from '@protocol'

import { $companionEditors, updateCompanionEditors } from './companion-editor-state'
import { PersonaEditor, PersonaReadout } from './persona-editor'
import {
  PERSONA_FIELD_KEYS,
  personaBase,
  type PersonaFieldErrors,
  personaFieldMeta,
  personaValues,
  REQUIRED_FIELDS
} from './persona-groups'
import styles from './persona-page.module.css'
import { PortraitCard } from './portrait-card'

const $savingSessions = atom<readonly string[]>([])

export function PersonaPage(): React.ReactElement {
  const dict = useStrings()
  const t = dict.settings.persona
  const auth = useStore($auth)
  const persona = useStore($persona)
  const draft = useStore($companionEditors).persona
  const sessionsSaving = useStore($savingSessions)
  const [errors, setErrors] = useState<PersonaFieldErrors>({})
  const [failure, setFailure] = useState<string | null>(null)
  const formId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const requestedFocus = useRef<'editor' | 'profile' | null>(null)
  const begin = useAsyncGuard()

  const latest = personaValues(persona)
  const latestBase = personaBase(persona)
  const meta = personaFieldMeta(t)
  const sessionId = auth.kind === 'authenticated' ? auth.snapshot.sessionId : null
  const busy = sessionId !== null && sessionsSaving.includes(sessionId)
  const editing = draft !== null

  const editedFields = draft
    ? PERSONA_FIELD_KEYS.filter(key => draft.values[key].trim() !== (draft.base[key] ?? ''))
    : []

  const changedElsewhere = draft ? PERSONA_FIELD_KEYS.filter(key => latestBase[key] !== draft.base[key]) : []
  const conflict = changedElsewhere.length > 0
  const dirty = editedFields.length > 0

  useLayoutEffect(() => {
    const target = requestedFocus.current

    if ((target === 'editor' && editing) || (target === 'profile' && !editing)) {
      requestedFocus.current = null

      if (scrollRef.current) {
        scrollRef.current.scrollTop = 0
      }

      const selector = editing ? '#persona-field-name' : '[data-persona-edit-trigger]'
      rootRef.current?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true })
    }
  }, [editing])

  useLayoutEffect(() => {
    if (conflict && failure) {
      rootRef.current?.querySelector<HTMLElement>('[data-persona-conflict]')?.focus()
    }
  }, [conflict, failure])

  const startEditing = (): void => {
    requestedFocus.current = 'editor'
    setErrors({})
    setFailure(null)
    updateCompanionEditors({ persona: { values: latest, base: latestBase } })
  }

  const finishEditing = (): void => {
    requestedFocus.current = 'profile'
    updateCompanionEditors({ persona: null })
  }

  const changeField = (key: PersonaEditableField, value: string): void => {
    const current = $companionEditors.get().persona

    if (current) {
      updateCompanionEditors({ persona: { ...current, values: { ...current.values, [key]: value } } })
      setErrors(previous => ({ ...previous, [key]: undefined }))
    }
  }

  const save = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault()

    if (!draft || !dirty || conflict || !sessionId || $savingSessions.get().includes(sessionId)) {
      return
    }

    const nextErrors: PersonaFieldErrors = {}

    if (!draft.values.name.trim()) {
      nextErrors.name = t.hintEmptyName
    }

    if (!draft.values.speaking_style.trim()) {
      nextErrors.speaking_style = t.hintEmptySpeakingStyle
    }

    setErrors(nextErrors)
    setFailure(null)

    const first = REQUIRED_FIELDS.find(key => nextErrors[key])

    if (first) {
      const field = rootRef.current?.querySelector<HTMLElement>(`#persona-field-${first}`)
      field?.focus({ preventScroll: true })
      field?.scrollIntoView({ block: 'nearest' })

      return
    }

    const isLive = begin()
    const isCurrent = captureAuthScope()

    if (!isCurrent) {
      return
    }

    // 同一 renderer 内切页再返回时，仍由已发出的保存请求收尾。
    $savingSessions.set([...$savingSessions.get(), sessionId])

    const completeDraft = (): void => {
      if (deepEqual($companionEditors.get().persona, draft)) {
        if (isLive()) {
          finishEditing()
        } else {
          updateCompanionEditors({ persona: null })
        }
      }
    }
    void (async () => {
      try {
        const definition = Object.fromEntries(PERSONA_FIELD_KEYS.map(key => [key, draft.values[key].trim()]))

        const saved = await requestResource('companion.put_persona', {
          body: { definition_json: definition, expected_fields: draft.base }
        })

        if (!isCurrent()) {
          return
        }

        if (
          saved?.is_complete !== true ||
          !PERSONA_FIELD_KEYS.every(key => (saved.definition_json?.[key] ?? '') === definition[key]) ||
          !applyPersonaResponse(saved)
        ) {
          throw new Error(t.hintSaveFailed)
        }

        completeDraft()
      } catch (error) {
        if (!isCurrent()) {
          return
        }

        const refreshed = await hydratePersona(true)

        if (!isCurrent()) {
          return
        }

        const current = personaValues($persona.get())

        if (refreshed.ok && PERSONA_FIELD_KEYS.every(key => current[key] === draft.values[key].trim())) {
          completeDraft()
        } else {
          const message = ipcErrorStatus(error) === 409 ? dict.common.changedElsewhere : t.hintSaveFailed

          if (isLive()) {
            setFailure(failureText(error, message))
          } else {
            notifyError(error, message)
          }
        }
      } finally {
        $savingSessions.set($savingSessions.get().filter(id => id !== sessionId))
      }
    })()
  }

  return (
    <div className={styles.page} ref={rootRef}>
      <div className={styles.scroll} ref={scrollRef}>
        <PortraitCard
          name={latest.name.trim() || t.defaultName}
          onEdit={startEditing}
          relationship={latest.relationship.trim()}
          visible={!editing}
        />
        {draft ? (
          <form id={formId} onSubmit={save}>
            <h1 className={styles.formTitle}>{t.editProfile}</h1>
            {conflict ? (
              <section className={styles.conflict} data-persona-conflict tabIndex={-1}>
                <p role="status">{dict.common.changedElsewhere}</p>
                <dl className={styles.latestValues}>
                  {changedElsewhere.map(key => (
                    <div className={styles.readoutRow} key={key}>
                      <dt>{meta[key].label}</dt>
                      <dd>{latest[key] || '—'}</dd>
                    </div>
                  ))}
                </dl>
                <button
                  className={cn(BTN_SUBTLE, styles.action)}
                  disabled={busy}
                  onClick={() => {
                    const values = { ...latest }

                    for (const key of editedFields) {
                      values[key] = draft.values[key]
                    }

                    updateCompanionEditors({ persona: { base: latestBase, values } })
                    setFailure(null)
                  }}
                  type="button"
                >
                  {dict.common.keepMyEdits}
                </button>
              </section>
            ) : null}
            <PersonaEditor disabled={busy} errors={errors} onChange={changeField} values={draft.values} />
          </form>
        ) : (
          <PersonaReadout values={latest} />
        )}
      </div>
      {draft ? (
        <CreationActionBar
          className={styles.actions}
          description={
            failure && !conflict ? (
              <CreationFeedback state="error" title={failure} />
            ) : dirty ? (
              <span className={styles.dirty}>{dict.common.unsavedChanges}</span>
            ) : undefined
          }
        >
          <button className={cn(BTN_GHOST, styles.action)} disabled={busy} onClick={finishEditing} type="button">
            {dict.common.cancel}
          </button>
          <button
            className={cn(BTN_PRIMARY, styles.action)}
            disabled={busy || !dirty || conflict}
            form={formId}
            type="submit"
          >
            {busy ? dict.common.saving : dict.common.saveChanges}
          </button>
        </CreationActionBar>
      ) : null}
    </div>
  )
}
