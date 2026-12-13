import { useStore } from '@nanostores/react'
import type React from 'react'

import { usePanelAction } from '@/shared/hooks/use-panel-action'
import { RefreshCw, Sparkles } from '@/shared/lib/icons'
import { useStrings } from '@/shared/strings'
import { BTN_SUBTLE, HINT_TEXT, LibraryStatusBanner, LibraryToolbar, Pager, SettingCard, Spinner } from '@/ui'
import { AssetLibraryCard, AssetLibraryGrid } from '@/ui/asset-library-card'

import { LibraryImage } from '../library-image'

import { $sceneCreationIssue, $sceneTaskLoadFailed, hydrateScene, PAGE_SIZE, type SceneAsset } from './scene'
import { SceneCreationCheckActions } from './scene-creation-check-actions'
import { sceneTaskFeedback } from './scene/task-feedback'

interface SceneLibraryViewProps {
  entries: SceneAsset[]
  onCreate: () => void
  onCheckStatus: () => Promise<void>
  onOpen: (sceneId: string) => void
  onRetryLoad: () => void
  onSearch: () => void
  onSetPage: (page: number) => void
  onQueryChange: (query: string) => void
  page: number
  task: SceneAsset | null
  query: string
  slow: boolean
  status: 'idle' | 'loading' | 'loaded' | 'error'
  total: number
  hasMore: boolean
}

export function SceneLibraryView({
  entries,
  onCreate,
  onCheckStatus,
  onOpen,
  onRetryLoad,
  onSearch,
  onSetPage,
  onQueryChange,
  page,
  task,
  query,
  slow,
  status,
  total,
  hasMore
}: SceneLibraryViewProps): React.JSX.Element {
  const strings = useStrings()
  const t = strings.living.scene
  const taskFailed = useStore($sceneTaskLoadFailed)
  const creationIssue = useStore($sceneCreationIssue)
  const { run, busyKey } = usePanelAction()
  const feedback = sceneTaskFeedback(task, strings, slow)
  const checking = busyKey === 'check'

  const checkStatus = (): void => {
    void run(() => onCheckStatus(), { failure: t.loadFailed, key: 'check' })
  }

  return (
    <>
      <LibraryToolbar
        createLabel={strings.creationHome.newEnvironment}
        onCreate={onCreate}
        onQueryChange={onQueryChange}
        onSearch={onSearch}
        query={query}
        searchLabel={t.search}
      />

      <LibraryStatusBanner
        candidates={[
          status === 'error' || taskFailed
            ? {
                state: 'error',
                title: status === 'error' ? t.loadFailed : strings.living.toasts.sceneStatusRefreshFailed,
                actions: (
                  <button
                    className={BTN_SUBTLE}
                    onClick={taskFailed ? () => void hydrateScene() : onRetryLoad}
                    type="button"
                  >
                    <RefreshCw className="size-3.5" />
                    <span>{strings.common.retry}</span>
                  </button>
                )
              }
            : null,
          creationIssue?.outcome === 'unknown'
            ? {
                state: 'unknown',
                title: strings.creation.unknown,
                description: creationIssue.inspected ? strings.creation.inspectionHint : t.submissionUnknown,
                actions: <SceneCreationCheckActions checking={checking} issue={creationIssue} onCheck={checkStatus} />
              }
            : null,
          task && feedback
            ? {
                ...feedback,
                actions: (
                  <button className={BTN_SUBTLE} onClick={() => onOpen(task.id)} type="button">
                    {t.openDetails}
                  </button>
                )
              }
            : null
        ]}
      />

      {entries.length > 0 ? (
        <AssetLibraryGrid>
          {entries.map(entry => {
            const isRegenerating = entry.regeneration?.status === 'pending'

            return (
              <AssetLibraryCard
                description={entry.description || t.needsDescription}
                footer={
                  <>
                    <span className={`${HINT_TEXT} min-w-0 flex-1 truncate`}>
                      {sceneTaskFeedback(entry, strings)?.title ?? t.statuses[entry.status]}
                    </span>
                    <span className="shrink-0 text-[10px] text-muted">{t.openDetails}</span>
                  </>
                }
                id={entry.id}
                key={entry.id}
                onOpen={() => onOpen(entry.id)}
                openLabel={`${t.openDetails}: ${entry.title || t.untitled}`}
                preview={
                  <>
                    <LibraryImage alt={entry.title || t.historyAltFallback} url={entry.url} />
                    {isRegenerating ? (
                      <span className="absolute bottom-2 left-2 inline-flex items-center gap-1.5 rounded-full bg-black/60 px-2 py-1 text-[10px] text-white">
                        <Spinner size="sm" />
                        {t.imageRegenerating}
                      </span>
                    ) : null}
                  </>
                }
                title={entry.title || t.untitled}
              />
            )
          })}
        </AssetLibraryGrid>
      ) : status !== 'loaded' ? null : (
        <SettingCard>
          <div className="space-y-3 p-6 text-center">
            <Sparkles className="mx-auto size-6 text-accent" />
            <p className="text-xs text-muted">{query.trim() ? t.emptySearch : t.emptyLibrary}</p>
          </div>
        </SettingCard>
      )}

      <Pager
        disabled={status === 'loading'}
        hasMore={hasMore}
        onPageChange={onSetPage}
        page={page}
        total={total}
        totalPages={Math.ceil(total / PAGE_SIZE)}
      />
    </>
  )
}
