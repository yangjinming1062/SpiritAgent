import { useStore } from '@nanostores/react'
import type React from 'react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

import { $systemPresets, fetchSystemPresets } from '@/features/conversation'
import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { useResourceRefresh } from '@/shared/hooks/use-reconnect-reload'
import { notifyError } from '@/shared/store/notifications'
import { useStrings } from '@/shared/strings'
import { EmptyState, ErrorBanner, LoadingBlock, Pager } from '@/ui'
import type { CompanionMemoryBrowser } from '@client-shared/ipc/ui-state'
import type { MemoryCounts, MemoryItem, SystemPresetSummary } from '@protocol'

import { $companionEditors, memoryBrowser, updateCompanionEditors, updateMemoryBrowser } from './companion-editor-state'
import { memoryCountBucket, MemoryItemCard } from './memory-item'
import { memoryPage } from './memory-requests'
import { MemoryRecallFilters, type MemorySectionId, MemoryToolbar } from './memory-toolbar'
import { useMemoryEdits } from './use-memory-edits'
import { UserProfileSection } from './user-profile-section'

const PAGE_SIZE = 20

export function MemorySection(): React.ReactElement {
  const presets = useStore($systemPresets)
  const memory = useStore($companionEditors).memory
  const [filtersOpen, setFiltersOpen] = useState(false)
  const filterSource = useRef<HTMLSelectElement>(null)
  const restoreSourceFocus = useRef(false)
  const { presetId, section } = memory

  useEffect(() => {
    void fetchSystemPresets()
  }, [])

  useLayoutEffect(() => {
    if (restoreSourceFocus.current) {
      restoreSourceFocus.current = false
      filterSource.current?.focus({ preventScroll: true })
    }
  }, [presetId])

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      <MemoryToolbar
        onChangeSection={(next: MemorySectionId) =>
          updateCompanionEditors({
            memory: { ...$companionEditors.get().memory, section: next }
          })
        }
        section={section}
      />
      {section === 'profile' ? (
        <UserProfileSection />
      ) : (
        <RecallBrowser
          filtersOpen={filtersOpen}
          filterSource={filterSource}
          key={presetId}
          onChangePreset={next => {
            restoreSourceFocus.current = document.activeElement === filterSource.current
            updateCompanionEditors({ memory: { ...$companionEditors.get().memory, presetId: next } })
          }}
          onToggleFilters={() => setFiltersOpen(open => !open)}
          presetId={presetId}
          presets={presets}
        />
      )}
    </div>
  )
}

function RecallBrowser({
  filterSource,
  filtersOpen,
  onChangePreset,
  onToggleFilters,
  presetId,
  presets
}: {
  filterSource: React.Ref<HTMLSelectElement>
  filtersOpen: boolean
  onChangePreset: (id: string) => void
  onToggleFilters: () => void
  presetId: string
  presets: readonly SystemPresetSummary[]
}): React.ReactElement {
  const dict = useStrings()
  const t = dict.settings.memory
  const memory = useStore($companionEditors).memory
  const browser = memory.browsers[presetId] ?? memoryBrowser(presetId)
  const { status, page, query } = browser
  const cursor = browser.cursors[page]
  const [rows, setRows] = useState<MemoryItem[]>([])
  const [counts, setCounts] = useState<MemoryCounts | null>(null)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [openRow, setOpenRow] = useState<{ id: string; mode: 'read' | 'edit' } | null>(null)
  const loadId = useRef(0)
  const listRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<HTMLElement>(null)
  const begin = useAsyncGuard()

  const load = useCallback(
    async (background = false): Promise<void> => {
      const sameFilter = (): boolean => {
        const current = memoryBrowser(presetId)

        return current.status === status && current.page === page && current.query === query
      }

      if (!sameFilter()) {
        return
      }

      const isLive = begin()
      const requestId = ++loadId.current

      if (!background) {
        setLoading(true)
        setRows([])
      }

      setLoadError(null)

      try {
        const result = await memoryPage({
          kind: 'recall',
          status,
          system_preset_id: presetId,
          q: query.trim(),
          cursor,
          limit: PAGE_SIZE
        })

        if (!isLive() || !sameFilter() || requestId !== loadId.current) {
          return
        }

        if (
          result.next_cursor &&
          memoryBrowser(presetId)
            .cursors.slice(0, page + 1)
            .includes(result.next_cursor)
        ) {
          throw new Error(t.loadFailedHint)
        }

        setRows(result.memories)
        setCounts(result.counts)
        setNextCursor(result.next_cursor)

        if (page > 0 && !result.memories.length) {
          updateMemoryBrowser(presetId, { page: page - 1 })
          setOpenRow(null)
        }
      } catch (error) {
        if (!isLive() || requestId !== loadId.current) {
          return
        }

        setLoadError(t.loadFailedHint)
        notifyError(error, t.loadFailedToast)
      } finally {
        if (isLive() && requestId === loadId.current) {
          setLoading(false)
        }
      }
    },
    [begin, cursor, page, presetId, query, status, t.loadFailedHint, t.loadFailedToast]
  )

  useEffect(() => {
    const timeout = window.setTimeout(() => void load(), 200)

    return () => {
      window.clearTimeout(timeout)
      loadId.current += 1
    }
  }, [load])
  const refresh = useCallback(() => load(true), [load])
  useResourceRefresh('memory.changed', presetId, () => void refresh())

  useLayoutEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = memoryBrowser(presetId).scrollTop
    }
  }, [loading, presetId])

  const changeFilter = (filter: Partial<Pick<CompanionMemoryBrowser, 'page' | 'query' | 'status'>>): void => {
    if (listRef.current) {
      listRef.current.scrollTop = 0
    }

    setSavedHint(null)
    const paging = filter.page !== undefined
    updateMemoryBrowser(presetId, {
      page: 0,
      ...filter,
      cursors: paging ? browser.cursors : [null],
      scrollTop: 0
    })
    setOpenRow(null)
  }

  const editRow = (id: string): void => {
    setOpenRow({ id, mode: 'edit' })
    setSavedHint(null)
    window.requestAnimationFrame(() => {
      const list = listRef.current
      const editor = editorRef.current

      if (list && editor) {
        list.scrollTop += editor.getBoundingClientRect().top - list.getBoundingClientRect().top
      }

      document.getElementById(`memory-${id}`)?.focus({ preventScroll: true })
    })
  }

  const closeEditor = (id: string): void => {
    setOpenRow({ id, mode: 'read' })
    window.requestAnimationFrame(() => {
      listRef.current
        ?.querySelector<HTMLButtonElement>(`[data-memory-id="${CSS.escape(id)}"]`)
        ?.focus({ preventScroll: true })
    })
  }

  const { hint, setHint, savedHint, setSavedHint, item } = useMemoryEdits(
    refresh,
    updated => {
      const previous = rows.find(row => row.id === updated.id)

      if (!previous) {
        return
      }

      setRows(current =>
        current.map(row => (row.id === updated.id && row.content_version <= updated.content_version ? updated : row))
      )
      const from = memoryCountBucket(previous)
      const to = memoryCountBucket(updated)

      if (!from || !to) {
        void refresh()
      } else if (from !== to) {
        setCounts(
          current =>
            current && {
              ...current,
              [to]: (current[to] ?? 0) + 1,
              [from]: Math.max(0, (current[from] ?? 0) - 1)
            }
        )
      }
    },
    () => setOpenRow(null)
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      <MemoryRecallFilters
        counts={counts}
        filterSource={filterSource}
        onChangePreset={onChangePreset}
        onChangeQuery={next => changeFilter({ query: next })}
        onChangeStatus={next => changeFilter({ status: next })}
        onToggle={onToggleFilters}
        open={filtersOpen}
        presetId={presetId}
        presets={presets}
        query={query}
        status={status}
      />
      {hint || loadError ? (
        <ErrorBanner
          message={hint ?? loadError ?? ''}
          onRetry={() => {
            setHint(null)
            void load()
          }}
          retryLabel={dict.common.retry}
        />
      ) : null}
      {savedHint ? (
        <p aria-live="polite" className="text-xs text-muted">
          {savedHint}
        </p>
      ) : null}
      {loading ? (
        <LoadingBlock label={t.loading} />
      ) : rows.length === 0 ? (
        !hint ? (
          <EmptyState title={query ? dict.settings.persona.memoryNoMatch : t.empty} />
        ) : null
      ) : (
        <>
          <div
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
            onScroll={event => updateMemoryBrowser(presetId, { scrollTop: event.currentTarget.scrollTop })}
            ref={listRef}
          >
            <div className="divide-y divide-line-hairline rounded-xl border border-line-hairline bg-surface-card">
              {rows.map(row => {
                const isOpen = openRow?.id === row.id
                const editing = isOpen && openRow.mode === 'edit'
                const expanded = isOpen && openRow.mode === 'read'

                return (
                  <MemoryItemCard
                    {...item(row)}
                    cardRef={editing ? editorRef : undefined}
                    editing={editing}
                    expanded={expanded}
                    filterStatus={status}
                    key={row.id}
                    onClose={() => closeEditor(row.id)}
                    onEdit={() => editRow(row.id)}
                    onToggle={() => {
                      setOpenRow(expanded ? null : { id: row.id, mode: 'read' })
                      setSavedHint(null)
                    }}
                  />
                )
              })}
            </div>
          </div>
          <Pager
            hasMore={Boolean(nextCursor)}
            onPageChange={next => {
              if (next > page && nextCursor) {
                updateMemoryBrowser(presetId, {
                  cursors: [...browser.cursors.slice(0, page + 1), nextCursor],
                  page: next,
                  scrollTop: 0
                })
                setOpenRow(null)
              } else if (next < page) {
                changeFilter({ page: next })
              }
            }}
            page={page}
          />
        </>
      )}
    </div>
  )
}
