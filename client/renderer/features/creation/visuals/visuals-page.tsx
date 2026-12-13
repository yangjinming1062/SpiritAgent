import { useStore } from '@nanostores/react'
import { IconPlayerPlay } from '@tabler/icons-react'
import type React from 'react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import { $appNavigationTarget, getAppNavigation, openCreation } from '@/app/navigation/app-navigation'
import { useNavigationDetail } from '@/app/navigation/navigation-detail'
import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { useLatestRef } from '@/shared/hooks/use-latest-ref'
import { usePanelAction } from '@/shared/hooks/use-panel-action'
import { ArrowLeft, ChevronDown, ImagePlus, Plus, SlidersHorizontal } from '@/shared/lib/icons'
import { currentClearEpoch } from '@/shared/lib/storage'
import { cn } from '@/shared/lib/utils'
import { $auth } from '@/shared/store/auth'
import { $presentation } from '@/shared/store/presentation'
import { useStrings } from '@/shared/strings'
import {
  Badge,
  BTN_GHOST,
  BTN_PRIMARY,
  BTN_SUBTLE,
  CapsuleTabs,
  confirmAction,
  EmptyState,
  ErrorBanner,
  FIELD_LABEL,
  INPUT_CLASS,
  LoadingBlock,
  Pager,
  SearchField,
  SettingsContent
} from '@/ui'
import type { PageFocus } from '@ipc/contracts'
import type { VisualItem, VisualJob, VisualJobCommand } from '@protocol'

import { isPendingVisualState, showVisualJobRecord, VISUAL_LIBRARY_SECTIONS } from '../../../../../shared/visuals'
import { LibraryImage } from '../library-image'

import { visualsApi } from './api'
import {
  clearVisualDetail,
  commandVisualJob,
  loadVisualDetail,
  playVisualOnce,
  refreshVisualJobs,
  refreshVisualPresentation,
  refreshVisuals,
  regenerateVisual,
  setVisualPreferences
} from './library'
import {
  $visualsDetail,
  $visualsDetailError,
  $visualsError,
  $visualsJobs,
  $visualsLibraryPage,
  $visualsLoading,
  $visualsPresentation
} from './state'
import { VisualCreatePanel } from './visual-create-panel'
import { VisualDetailView } from './visual-detail-view'
import { VisualJobDetail, VisualJobRow } from './visual-job-row'
import type { VisualsCopy } from './visual-labels'
import { formatDuration, visualDisplayTitle, visualJobLabel } from './visual-labels'
import { PlayBadge } from './visual-play-badge'
import {
  $visualsUi,
  readVisualsScroll,
  rememberVisualsScroll,
  selectVisualsSection,
  updateVisualsFilters
} from './visuals-state'

const PAGE_SIZE = 12
type DetailTarget = { kind: 'visual' | 'job'; id: string } | null
type CreationFocus = Extract<PageFocus, { page: 'creation' }>

export function VisualsPage(): React.JSX.Element {
  const dict = useStrings()
  const t = dict.visuals
  const auth = useStore($auth)
  const { focus } = useStore($appNavigationTarget)
  const { section, sections } = useStore($visualsUi)
  const ui = sections[section]
  const loadedPage = useStore($visualsLibraryPage)
  const page = loadedPage?.section === section && loadedPage.cursor === ui.cursors[ui.page] ? loadedPage : null
  const items = page?.visuals ?? []
  const recentJobs = useStore($visualsJobs)
  const total = page?.total ?? null
  const nextCursor = page?.next_cursor ?? null
  const loading = useStore($visualsLoading)
  const error = useStore($visualsError)
  const detailState = useStore($visualsDetail)
  const detailError = useStore($visualsDetailError)
  const projection = useStore($visualsPresentation)
  const { effectiveMode, stageAvailable, status } = useStore($presentation)
  const [draftQuery, setDraftQuery] = useState(ui.query)
  const [draftSource, setDraftSource] = useState(ui.source)
  const [recordsOpen, setRecordsOpen] = useState(false)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const focusReturn = useRef<string | null>(null)
  const { run, busy } = usePanelAction()

  const scrollRef = useRef<HTMLDivElement>(null)

  const [target, setTarget] = useNavigationDetail<DetailTarget>(({ location, focus }) => {
    if (location.page !== 'creation' || location.section !== 'visuals' || focus.page !== 'creation') {
      return undefined
    }

    if (focus.visualJobId) {
      return { kind: 'job', id: focus.visualJobId }
    }

    return focus.visualId ? { kind: 'visual', id: focus.visualId } : null
  }, null)

  const authenticated = auth.kind === 'authenticated'
  const selectedId = target?.kind === 'visual' ? target.id : null
  const editor = focus.page === 'creation' && !focus.visualId && !focus.visualJobId ? focus.visualEditor : undefined
  const returnTo = focus.page === 'creation' ? (focus.visualReturnTo ?? 'visuals') : 'visuals'
  const libraryVisible = !editor && target === null
  const listReady = page !== null
  const begin = useAsyncGuard()
  const latest = useLatestRef(target)
  useEffect(() => {
    if (libraryVisible && page && !loading && !error && page.visuals.length === 0 && ui.page > 0) {
      updateVisualsFilters({ page: ui.page - 1 })
    }
  }, [error, libraryVisible, loading, page, ui.page])

  useEffect(() => {
    if (!authenticated || !libraryVisible) {
      return
    }

    void refreshVisuals({
      query: ui.query || undefined,
      media_kind: section === 'complete' && ui.mediaKind !== 'all' ? ui.mediaKind : undefined,
      source: ui.source || undefined,
      section,
      cursor: ui.cursors[ui.page] ?? undefined,
      include_total: true,
      limit: PAGE_SIZE
    })
  }, [authenticated, libraryVisible, section, ui.query, ui.mediaKind, ui.source, ui.page, ui.cursors])

  useLayoutEffect(() => {
    setDraftQuery(ui.query)
    setDraftSource(ui.source)
  }, [section, ui.query, ui.source])

  useEffect(() => {
    if (!authenticated || editor) {
      return
    }

    void refreshVisualPresentation()
    void refreshVisualJobs()
  }, [authenticated, editor])

  useEffect(() => {
    if (authenticated && selectedId !== null) {
      void loadVisualDetail(selectedId)

      return clearVisualDetail
    }
  }, [authenticated, selectedId])

  useLayoutEffect(() => {
    const scroller = scrollRef.current

    if (!scroller || !libraryVisible || !listReady) {
      return
    }

    const epoch = currentClearEpoch()
    scroller.scrollTo({ top: readVisualsScroll(section) })

    const saveScroll = (): void => {
      if (currentClearEpoch() === epoch) {
        rememberVisualsScroll(section, scroller.scrollTop)
      }
    }

    scroller.addEventListener('scroll', saveScroll, { passive: true })

    return () => scroller.removeEventListener('scroll', saveScroll)
  }, [libraryVisible, listReady, section, ui.mediaKind, ui.page, ui.query, ui.source])

  useLayoutEffect(() => {
    const scroller = scrollRef.current

    if (!scroller) {
      return
    }

    if (!libraryVisible) {
      scroller.scrollTop = 0

      if (!editor) {
        scroller.querySelector('button')?.focus({ preventScroll: true })
      }

      return
    }

    const destination = focusReturn.current

    const trigger =
      destination && scroller.querySelector<HTMLElement>(`[data-visual-return="${CSS.escape(destination)}"]`)

    const destinationControl = trigger || scroller.querySelector('h1')
    destinationControl?.focus({ preventScroll: true })
    focusReturn.current = null
  }, [editor, libraryVisible, target])

  const detail = detailState?.id === selectedId ? detailState.detail : null
  const currentVisualId = projection?.current_visual?.id ?? null
  const defaultVisualId = projection?.default_visual_id ?? null
  const jobs = new Map(recentJobs.map(job => [job.id, job]))

  for (const job of page?.jobs ?? []) {
    const recent = jobs.get(job.id)

    if (!recent || Date.parse(job.updated_at) > Date.parse(recent.updated_at)) {
      jobs.set(job.id, job)
    }
  }

  const records = [...jobs.values()].filter(
    job => (job.asset_kind === 'actor' ? section === 'sprite' : section === 'complete') && showVisualJobRecord(job)
  )

  const submitFilters = (): void => {
    updateVisualsFilters({ query: draftQuery.trim(), page: 0 })
  }

  const closeDetail = (): void => {
    clearVisualDetail()
    setTarget(null)

    const currentFocus = getAppNavigation().focus

    if (currentFocus.page === 'creation' && (currentFocus.visualJobId || currentFocus.visualId)) {
      void openCreation('visuals')
    }
  }

  const reloadDetail = async (): Promise<void> => {
    if (selectedId !== null) {
      await loadVisualDetail(selectedId, { fresh: true })
    }
  }

  const jobCommand = (job: VisualJob, command: VisualJobCommand, onChanged?: () => void): void => {
    const live = begin()

    const apply = (): Promise<void> =>
      run(
        async () => {
          await commandVisualJob(job.id, command)

          if (live() && latest.current === target) {
            onChanged?.()
            await reloadDetail()
          }
        },
        { failure: t.jobCommandFailed }
      )

    if (command === 'cancel') {
      void confirmAction({
        title: t.cancelTitle,
        description: visualJobLabel(job, t),
        confirmLabel: t.jobCancelConfirm,
        variant: 'destructive'
      }).then(confirmed => {
        if (confirmed && live() && latest.current === target) {
          void apply()
        }
      })

      return
    }

    void apply()
  }

  const redoDetail = (feedback: string, videoFeedback: string): void => {
    if (!detail) {
      return
    }

    void run(
      async () => {
        await regenerateVisual(detail.id, {
          expected_version: detail.version,
          feedback: feedback.trim() || undefined,
          video_feedback: videoFeedback.trim() || undefined
        })
        await reloadDetail()
      },
      { failure: t.redoFailed }
    )
  }

  const upgradeDetail = (description: string): void => {
    if (detail) {
      void run(
        async () => {
          await visualsApi.upgradeToVideo(detail.id, detail.version, description.trim())
          await Promise.all([reloadDetail(), refreshVisuals(), refreshVisualJobs()])
        },
        { failure: t.upgradeFailed }
      )
    }
  }

  const deleteDetail = (): void => {
    if (!detail) {
      return
    }

    const live = begin()
    void confirmAction({
      title: t.deleteTitle,
      description: detail.title,
      confirmLabel: t.delete,
      variant: 'destructive'
    }).then(confirmed => {
      if (!confirmed || !live() || latest.current !== target) {
        return
      }

      void run(
        async () => {
          await visualsApi.delete(detail.id)

          if (live() && latest.current === target) {
            closeDetail()
            updateVisualsFilters({ page: 0 })
          } else {
            void refreshVisuals()
          }
        },
        { failure: t.deleteFailed }
      )
    })
  }

  const setDefaultWallpaper = (): void => {
    if (!detail) {
      return
    }

    const clearing = defaultVisualId === detail.id

    void run(() => setVisualPreferences({ default_visual_id: clearing ? null : detail.id }), {
      failure: t.defaultWallpaperFailed,
      success: name =>
        clearing ? t.defaultWallpaperCleared : name ? t.defaultWallpaperSetWithOutfit(name) : t.defaultWallpaperSet
    })
  }

  const filterCount = Number(Boolean(ui.source)) + Number(section === 'complete' && ui.mediaKind !== 'all')
  const hasFilters = Boolean(ui.query || filterCount)
  const createLabel = section === 'sprite' ? t.composer.createSprite : t.composer.create

  const clearFilters = (): void => {
    setDraftQuery('')
    setDraftSource('')
    updateVisualsFilters({ query: '', source: '', mediaKind: 'all', page: 0 })
  }

  const openComposer = (visualEditor: NonNullable<CreationFocus['visualEditor']>): void => {
    void openCreation('visuals', { visualEditor, visualReturnTo: 'visuals' })
  }

  if (target?.kind === 'job') {
    return (
      <SettingsContent scrollRef={scrollRef}>
        <VisualJobDetail
          busy={busy}
          jobId={target.id}
          key={target.id}
          onBack={closeDetail}
          onCommand={jobCommand}
          onOpenVisual={id => setTarget({ kind: 'visual', id })}
        />
      </SettingsContent>
    )
  }

  if (selectedId !== null) {
    return (
      <SettingsContent scrollRef={scrollRef}>
        <VisualDetailView
          busy={busy}
          canPlayDesktopVideoOnce={
            defaultVisualId !== null && effectiveMode === 'desktop' && stageAvailable && status === 'active'
          }
          current={currentVisualId === selectedId}
          defaultWallpaper={defaultVisualId === selectedId}
          detail={detail}
          detailError={detailError}
          key={selectedId}
          onBack={closeDetail}
          onCommand={jobCommand}
          onDelete={deleteDetail}
          onPlayOnce={() => {
            if (detail) {
              void run(() => playVisualOnce(detail.id, detail.version), { failure: t.playOnceFailed })
            }
          }}
          onRedo={redoDetail}
          onRetryLoad={() => void reloadDetail()}
          onSetDefaultWallpaper={setDefaultWallpaper}
          onUpgrade={upgradeDetail}
        />
      </SettingsContent>
    )
  }

  if (editor) {
    return (
      <SettingsContent scrollRef={scrollRef}>
        <VisualCreatePanel
          editor={editor}
          key={`${editor}:${returnTo}`}
          onCreated={job => {
            selectVisualsSection(job.asset_kind === 'actor' ? 'sprite' : 'complete')
            setRecordsOpen(true)
            focusReturn.current = 'records'
            void openCreation('visuals', { visualJobId: job.id })
            void refreshVisualJobs()
          }}
          onExit={() => {
            focusReturn.current = editor === 'upload' ? 'upload' : 'create'
            void openCreation(returnTo)
          }}
          onUploaded={result => {
            selectVisualsSection(result.asset_kind === 'actor' ? 'sprite' : 'complete')
            focusReturn.current = 'upload'
            void openCreation('visuals', { visualId: result.id })
          }}
          returnTo={returnTo}
        />
      </SettingsContent>
    )
  }

  return (
    <SettingsContent scrollRef={scrollRef}>
      <div className="space-y-4">
        <header className="space-y-3">
          <button className={BTN_SUBTLE} onClick={() => void openCreation('home')} type="button">
            <ArrowLeft aria-hidden="true" className="size-3.5" />
            {dict.creationHome.back}
          </button>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h1 className="text-xl font-semibold text-strong focus:outline-none" tabIndex={-1}>
              {t.libraryTitle}
            </h1>
            <div className="flex flex-wrap gap-2">
              <button
                className={BTN_PRIMARY}
                data-visual-return="create"
                onClick={() => openComposer(section === 'sprite' ? 'sprite' : 'create')}
                type="button"
              >
                <Plus aria-hidden="true" className="size-3.5" />
                {createLabel}
              </button>
              <button
                className={BTN_SUBTLE}
                data-visual-return="upload"
                onClick={() => openComposer('upload')}
                type="button"
              >
                <ImagePlus aria-hidden="true" className="size-3.5" />
                {t.composer.upload}
              </button>
            </div>
          </div>
        </header>

        <div className="flex flex-wrap gap-2">
          <form
            className="flex min-w-48 flex-1 items-center gap-2"
            onSubmit={event => {
              event.preventDefault()
              submitFilters()
            }}
          >
            <SearchField
              ariaLabel={t.searchAria}
              className="min-w-0 max-w-none flex-1"
              onChange={value => {
                setDraftQuery(value)

                if (!value.trim() && ui.query) {
                  updateVisualsFilters({ query: '', page: 0 })
                }
              }}
              placeholder={t.searchAria}
              type="search"
              value={draftQuery}
            />
            <button className={cn(BTN_SUBTLE, 'shrink-0 whitespace-nowrap')} type="submit">
              {t.search}
            </button>
          </form>
          <button
            aria-controls="visual-library-filters"
            aria-expanded={filtersOpen}
            className={BTN_SUBTLE}
            onClick={() => setFiltersOpen(value => !value)}
            type="button"
          >
            <SlidersHorizontal aria-hidden="true" className="size-3.5" />
            {t.filters}
            {section === 'sprite' && <span>· {t.sections.sprite}</span>}
            {filterCount > 0 && <span>({filterCount})</span>}
          </button>
        </div>

        <div hidden={!filtersOpen} id="visual-library-filters">
          <div className="flex flex-wrap items-end gap-3 rounded-xl border border-line-hairline bg-surface-card p-3">
            <div>
              <span className={FIELD_LABEL}>{t.sectionLabel}</span>
              <CapsuleTabs
                ariaLabel={t.sectionLabel}
                onChange={selectVisualsSection}
                options={VISUAL_LIBRARY_SECTIONS.map(value => ({ value, label: t.sections[value] }))}
                size="sm"
                value={section}
                variant="segmented"
              />
            </div>
            {section === 'complete' && (
              <div>
                <span className={FIELD_LABEL}>{t.mediaKindLabel}</span>
                <CapsuleTabs
                  ariaLabel={t.mediaKindLabel}
                  onChange={value => updateVisualsFilters({ mediaKind: value, page: 0 })}
                  options={[
                    { value: 'all' as const, label: t.mediaKindAll },
                    { value: 'image' as const, label: t.mediaKindImage },
                    { value: 'video' as const, label: t.mediaKindVideo }
                  ]}
                  size="sm"
                  value={ui.mediaKind}
                  variant="segmented"
                />
              </div>
            )}
            <form
              className="flex min-w-52 flex-1 items-end gap-2"
              onSubmit={event => {
                event.preventDefault()
                updateVisualsFilters({ source: draftSource.trim(), page: 0 })
              }}
            >
              <label className="min-w-0 flex-1">
                <span className={FIELD_LABEL}>{t.sourceLabel}</span>
                <input
                  className={INPUT_CLASS}
                  onChange={event => setDraftSource(event.currentTarget.value)}
                  placeholder={section === 'sprite' ? t.spriteSourcePlaceholder : t.sourcePlaceholder}
                  type="search"
                  value={draftSource}
                />
              </label>
              <button className={BTN_SUBTLE} disabled={draftSource.trim() === ui.source} type="submit">
                {t.applyFilters}
              </button>
            </form>
            {hasFilters && (
              <button className={BTN_GHOST} onClick={clearFilters} type="button">
                {t.clearFilters}
              </button>
            )}
          </div>
        </div>

        {error && (
          <ErrorBanner message={t.loadFailed} onRetry={() => void refreshVisuals()} retryLabel={dict.common.retry} />
        )}

        {records.length > 0 && (
          <section className="rounded-xl border border-line-hairline bg-surface-card">
            <button
              aria-controls="visual-library-records"
              aria-expanded={recordsOpen}
              className="flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2.5 text-left text-xs font-semibold text-strong hover:bg-fill-hover focus-visible:outline-2 focus-visible:outline-accent"
              data-visual-return="records"
              onClick={() => setRecordsOpen(value => !value)}
              type="button"
            >
              {t.jobsHistoryTitle}
              <ChevronDown aria-hidden="true" className={cn('size-3.5', recordsOpen && 'rotate-180')} />
            </button>
            <div hidden={!recordsOpen} id="visual-library-records">
              {recordsOpen && (
                <div className="space-y-2 border-t border-line-hairline p-2">
                  {records.map(job => (
                    <VisualJobRow
                      busy={busy}
                      job={job}
                      key={job.id}
                      onCommand={command => jobCommand(job, command)}
                      onOpen={() => {
                        focusReturn.current = 'records'
                        setTarget(
                          job.state === 'succeeded' && job.result_visual_id
                            ? { kind: 'visual', id: job.result_visual_id }
                            : { kind: 'job', id: job.id }
                        )
                      }}
                      t={t}
                    />
                  ))}
                </div>
              )}
            </div>
          </section>
        )}

        {items.length === 0 && error ? null : items.length === 0 && (loading || !page) ? (
          <LoadingBlock label={t.loading} />
        ) : items.length === 0 ? (
          <EmptyState
            description={!hasFilters ? (section === 'sprite' ? t.spriteEmptyHint : t.emptyHint) : undefined}
            title={hasFilters ? t.emptySearch : section === 'sprite' ? t.spriteEmptyTitle : t.emptyTitle}
          />
        ) : (
          <>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {items.map(item => (
                <VisualCard
                  current={currentVisualId === item.id}
                  defaultWallpaper={defaultVisualId === item.id}
                  item={item}
                  key={item.id}
                  onSelect={() => {
                    focusReturn.current = item.id
                    setTarget({ kind: 'visual', id: item.id })
                  }}
                  t={t}
                />
              ))}
            </div>
            <Pager
              busy={busy || loading}
              hasMore={Boolean(nextCursor)}
              onPageChange={next => {
                if (next < ui.page) {
                  updateVisualsFilters({ page: next })
                } else if (nextCursor) {
                  updateVisualsFilters({
                    page: next,
                    cursors: [...ui.cursors.slice(0, ui.page + 1), nextCursor]
                  })
                }
              }}
              page={ui.page}
              total={total}
              totalPages={total === null ? null : Math.ceil(total / PAGE_SIZE)}
            />
          </>
        )}
      </div>
    </SettingsContent>
  )
}

/**
 * 封面上标明视频与时长，最多保留两个与当前状态有关的标记。
 */
function VisualCard({
  item,
  current,
  defaultWallpaper,
  onSelect,
  t
}: {
  item: VisualItem
  current: boolean
  defaultWallpaper: boolean
  onSelect: () => void
  t: VisualsCopy
}): React.JSX.Element {
  const analysisPending = isPendingVisualState(item.analysis_state)
  const title = visualDisplayTitle(item, t)
  const video = item.media_kind === 'video'
  const duration = video ? formatDuration(item.duration_ms, t.seconds) : null
  const marks: React.JSX.Element[] = []

  if (current) {
    marks.push(<Badge tone="accent">{t.currentMark}</Badge>)
  }

  if (defaultWallpaper) {
    marks.push(<Badge tone="accent">{t.defaultWallpaperMark}</Badge>)
  }

  if (marks.length < 2 && analysisPending) {
    marks.push(<Badge>{t.analysis.states[item.analysis_state ?? 'queued']}</Badge>)
  }

  if (marks.length < 2 && !analysisPending && !item.auto_playable) {
    marks.push(<PlayBadge label={t.autoPlayOff} playable={false} />)
  }

  return (
    <button
      aria-label={video ? [title, t.mediaKindVideo, duration].filter(Boolean).join(' · ') : title}
      className={cn(
        'group flex flex-col gap-2 rounded-2xl border p-2.5 text-left transition',
        'focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2',
        current
          ? 'border-accent-line bg-accent-soft/15 shadow-sm'
          : 'border-line-hairline bg-fill-faint/50 hover:border-line-strong hover:bg-fill-hover'
      )}
      data-visual-return={item.id}
      onClick={onSelect}
      type="button"
    >
      <div
        className={cn(
          'relative overflow-hidden rounded-xl bg-fill-trough',
          item.height > item.width ? 'aspect-[4/5]' : 'aspect-video'
        )}
      >
        <LibraryImage
          alt={t.coverAlt(title)}
          url={item.poster_url || (item.media_kind === 'image' ? item.media_url : '')}
        />
        {video ? (
          <span
            aria-hidden="true"
            className="absolute right-2 bottom-2 inline-flex items-center gap-1 rounded-md bg-black/75 px-1.5 py-1 text-[11px] text-white"
          >
            <IconPlayerPlay size={12} />
            {duration}
          </span>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-1">
        <span className="min-w-0 flex-1 truncate text-xs font-semibold text-strong">{title}</span>
        {marks.slice(0, 2)}
      </div>
    </button>
  )
}
