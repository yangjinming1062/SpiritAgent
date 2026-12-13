import { useRef, useState } from 'react'

import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { captureAuthScope } from '@/shared/lib/authed-api'
import { requestResource } from '@/shared/lib/resource-request'
import { notifyError } from '@/shared/store/notifications'
import { useStrings } from '@/shared/strings'
import { confirmAction } from '@/ui'
import type { MemoryItem } from '@protocol'

import { $companionEditors, completeMemoryDraft, editMemoryDraft, setMemoryDraft } from './companion-editor-state'
import { saveMemory } from './memory-requests'

export function useMemoryEdits(
  reload: () => Promise<unknown>,
  onSaved: (row: MemoryItem) => void,
  onForgotten: () => void
) {
  const dict = useStrings()
  const { memory: t, persona } = dict.settings
  const begin = useAsyncGuard()
  const running = useRef(false)
  const [busy, setBusy] = useState(false)
  const [hint, setHint] = useState<string | null>(null)
  const [savedHint, setSavedHint] = useState<string | null>(null)

  async function run(work: (current: () => boolean, live: () => boolean) => Promise<void>, success: string | null) {
    const current = captureAuthScope()

    if (!current || running.current) {
      return
    }

    const mounted = begin()
    const live = () => mounted() && current()
    running.current = true
    setBusy(true)
    setHint(null)
    setSavedHint(null)

    try {
      await work(current, live)

      if (live()) {
        setSavedHint(success)
      }
    } catch (error) {
      if (live()) {
        setHint(success ? t.saveFailedHint : t.deleteFailedHint)
        notifyError(error, success ? t.saveFailedToast : t.deleteFailedToast)
        void reload()
      }
    } finally {
      running.current = false

      if (mounted()) {
        setBusy(false)
      }
    }
  }

  function item(row: MemoryItem) {
    const profile = row.kind === 'user_profile'
    const kind = profile ? 'profileDrafts' : 'drafts'
    const key = profile ? 'extra:' + row.id : row.system_preset_id + ':' + row.id
    const draft = $companionEditors.get().memory[kind][key]
    const reset = () => setMemoryDraft(kind, key, undefined)

    return {
      row,
      draft,
      busy,
      onChange(value: string) {
        setSavedHint(null)
        setMemoryDraft(kind, key, editMemoryDraft(draft, value, row))
      },
      onKeepMine() {
        if (draft) {
          setMemoryDraft(kind, key, editMemoryDraft(undefined, draft.content, row))
        }
      },
      onReset: reset,
      onSave() {
        if (!draft || row.content_version !== draft.baseVersion) {
          return
        }

        void run(
          async (current, live) => {
            const updated = await saveMemory(row, draft, current)

            if (current()) {
              completeMemoryDraft(kind, key, draft, updated)
            }

            if (live()) {
              onSaved(updated)
            }
          },
          row.status === 'active' && (!row.expires_at || Date.parse(row.expires_at) > Date.now())
            ? t.saved
            : persona.memorySavedActive
        )
      },
      async onForget() {
        const live = begin()
        const owner = captureAuthScope()

        if (
          !owner ||
          running.current ||
          !(await confirmAction({
            title: profile ? persona.profileForgetOneTitle : persona.memoryForgetTitle,
            description: row.content,
            confirmLabel: dict.common.forget,
            variant: 'destructive'
          })) ||
          !live() ||
          !owner()
        ) {
          return
        }

        await run(async (current, visible) => {
          const result = await requestResource('resource_catalog.delete_memory', {
            path: { memory_id: row.id },
            query: { system_preset_id: row.system_preset_id }
          })

          if (result?.deleted !== true) {
            throw new Error(t.deleteFailedHint)
          }

          if (current()) {
            reset()
          }

          if (visible()) {
            onForgotten()
            await reload()
          }
        }, null)
      }
    }
  }

  return { hint, setHint, savedHint, setSavedHint, busy, item, run }
}
