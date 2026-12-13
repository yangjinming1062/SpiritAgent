import { useStore } from '@nanostores/react'
import type React from 'react'
import { useState } from 'react'

import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { captureAuthScope } from '@/shared/lib/authed-api'
import { requestResource } from '@/shared/lib/resource-request'
import { useStrings } from '@/shared/strings'
import { BTN_GHOST, BTN_SUBTLE, CreationActionBar, CreationFeedback, ErrorBanner, HINT_TEXT } from '@/ui'
import type { MemoryItem } from '@protocol'

import { $companionEditors, completeMemoryDraft, setMemoryDraft } from './companion-editor-state'
import { MemoryItemCard } from './memory-item'
import { validProfile } from './memory-requests'
import { useMemoryEdits } from './use-memory-edits'
import {
  confirmProfileChanges,
  conflictingProfileFields,
  PROFILE_FIELDS,
  profileChanges,
  profileChangesMatch,
  UserProfileForm,
  useUserProfileRows
} from './user-profile-form'

export function UserProfileSection(): React.ReactElement {
  const dict = useStrings()
  const t = dict.settings.memory
  const drafts = useStore($companionEditors).memory.profileDrafts
  const { rows, setRows, loading, load, loadError } = useUserProfileRows()
  const [editingExtra, setEditingExtra] = useState<string | null>(null)
  const begin = useAsyncGuard()
  const changes = profileChanges(drafts)
  const changed = PROFILE_FIELDS.filter(key => drafts[key])
  const conflicts = conflictingProfileFields(rows, drafts)
  const extras = rows?.filter(row => !PROFILE_FIELDS.some(key => key === row.slot_key)) ?? []

  const { busy, hint, setHint, savedHint, setSavedHint, item, run } = useMemoryEdits(
    () => load(true),
    updated => {
      setRows(
        current =>
          current?.map(row =>
            row.id === updated.id && row.content_version <= updated.content_version ? updated : row
          ) ?? null
      )
      setEditingExtra(null)
    },
    () => setEditingExtra(null)
  )

  async function saveProfile() {
    const live = begin()
    const owner = captureAuthScope()

    if (!owner || busy || !(await confirmProfileChanges(changes)) || !live() || !owner()) {
      return
    }

    await run(async (current, visible) => {
      function matches(values: MemoryItem[]) {
        return (
          validProfile(values) &&
          profileChangesMatch(values, changes) &&
          changes.every(
            change =>
              !change.value ||
              values.some(row => row.slot_key === change.field && row.content_version > change.expected_version)
          )
        )
      }

      let saved: MemoryItem[]

      try {
        const result = await requestResource('resource_catalog.patch_memory_profile', {
          body: { system_preset_id: 'companion', changes }
        })

        if (result.system_preset_id !== 'companion' || !matches(result.memories)) {
          throw new Error(t.saveFailedHint)
        }

        saved = result.memories
      } catch (error) {
        if (!visible()) {
          return
        }

        const latest = await load(true)

        if (!latest || !matches(latest)) {
          throw error
        }

        saved = latest
      }

      if (!current()) {
        return
      }

      for (const field of changed) {
        completeMemoryDraft(
          'profileDrafts',
          field,
          drafts[field],
          saved.find(row => row.slot_key === field)
        )
      }

      if (visible()) {
        setRows(saved)
      }
    }, t.saved)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      {savedHint ? (
        <p aria-live="polite" className="text-xs text-muted">
          {savedHint}
        </p>
      ) : null}
      {hint || loadError ? (
        <ErrorBanner
          message={hint || loadError || ''}
          onRetry={() => {
            setHint(null)
            void load()
          }}
          retryLabel={dict.common.retry}
        />
      ) : null}
      {loading ? (
        <p className={HINT_TEXT}>{t.loading}</p>
      ) : !rows ? null : (
        <>
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain pb-1 pr-1">
            <p className="max-w-xl text-xs leading-relaxed text-muted">{t.profile.hint}</p>
            <UserProfileForm
              busy={busy}
              drafts={drafts}
              onEdit={(key, value) => {
                setSavedHint(null)
                setMemoryDraft('profileDrafts', key, value)
              }}
              rows={rows}
            />
            {extras.map(row => (
              <MemoryItemCard
                key={row.id}
                {...item(row)}
                editing={editingExtra === row.id}
                onClose={() => setEditingExtra(null)}
                onEdit={() => {
                  setEditingExtra(row.id)
                  window.requestAnimationFrame(() => document.getElementById('memory-' + row.id)?.focus())
                }}
              />
            ))}
          </div>
          {changed.length > 0 || conflicts.length > 0 ? (
            <CreationActionBar
              description={
                conflicts.length > 0 ? (
                  <CreationFeedback state="error" title={dict.settings.persona.profileConflictHint} />
                ) : (
                  <span className={HINT_TEXT}>{dict.common.unsavedChanges}</span>
                )
              }
            >
              <button
                className={BTN_SUBTLE}
                disabled={busy || !changed.length || conflicts.length > 0}
                onClick={() => void saveProfile()}
                type="button"
              >
                {busy ? dict.common.saving : dict.common.saveChanges}
              </button>
              <button
                className={BTN_GHOST}
                disabled={busy || !changed.length}
                onClick={() => {
                  for (const field of PROFILE_FIELDS) {
                    setMemoryDraft('profileDrafts', field, undefined)
                  }
                }}
                type="button"
              >
                {dict.common.cancel}
              </button>
            </CreationActionBar>
          ) : null}
        </>
      )}
    </div>
  )
}
