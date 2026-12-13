import type React from 'react'

import { openMediaViewer, useMediaViewId } from '@/features/media'
import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { ImageIcon, Trash2 } from '@/shared/lib/icons'
import { cn } from '@/shared/lib/utils'
import {
  AssetLibraryCard,
  AssetLibraryGrid,
  Badge,
  BTN_SUBTLE,
  confirmAction,
  CreationFeedback,
  Disclosure,
  ErrorBanner,
  LibraryToolbar,
  SettingCard,
  SettingsContent
} from '@/ui'

import { LibraryImage } from '../library-image'

import { selectAppearanceDraft } from './appearance-ui-state'
import { OutfitUnknownActions } from './outfit-feedback'
import type { OutfitSectionModel } from './use-outfit-section'
import { hydrateWardrobe } from './wardrobe-store'

const CARD_ACTION_CLASS =
  'inline-flex h-6 items-center justify-center rounded-lg bg-fill-faint px-1.5 text-muted transition hover:bg-fill-hover hover:text-strong disabled:pointer-events-none disabled:opacity-40'

/** 造型列表：政策开关、搜索、卡片操作与结果未知反馈。 */
export function OutfitList({ model }: { model: OutfitSectionModel }): React.JSX.Element {
  const {
    session,
    t,
    common,
    dict,
    wardrobeStatus,
    search,
    startDesign,
    visibleOutfits,
    busyId,
    changeOutfit,
    completeDescription,
    currentOutfitId,
    removeOutfit,
    setDesigning,
    onSelectOutfit,
    libraryRef
  } = model

  const viewId = useMediaViewId()
  const begin = useAsyncGuard()

  return (
    <SettingsContent scrollRef={libraryRef}>
      <div className="space-y-4">
        {(session.busy || session.resultUnknown) && (
          <CreationFeedback
            actions={
              session.resultUnknown ? (
                <OutfitUnknownActions model={model} />
              ) : (
                <button className={BTN_SUBTLE} onClick={() => setDesigning(true)} type="button">
                  {t.actions.continueDesign}
                </button>
              )
            }
            description={
              session.resultUnknown
                ? session.inspected
                  ? dict.creation.inspectionHint
                  : t.design.timedOut
                : dict.creation.preserveCurrent
            }
            state={session.resultUnknown ? 'unknown' : 'working'}
            title={session.resultUnknown ? dict.creation.unknown : t.generating}
          />
        )}
        <LibraryToolbar
          createLabel={t.startAction}
          onCreate={startDesign}
          onQueryChange={search.onQueryChange}
          query={search.query}
          searchLabel={t.search}
        />
        {wardrobeStatus === 'error' && (
          <ErrorBanner message={t.loadFailed} onRetry={() => void hydrateWardrobe()} retryLabel={common.retry} />
        )}
        {wardrobeStatus === 'loaded' && currentOutfitId === null ? (
          <p className="text-xs text-muted">{t.noCurrentOutfit}</p>
        ) : null}

        <AssetLibraryGrid>
          {visibleOutfits.map(outfit => {
            const task = session.tasks.get(outfit.id)

            const statusLabel =
              task === 'unknown'
                ? dict.creation.unknown
                : task === 'confirming'
                  ? common.saving
                  : task === 'generating'
                    ? t.generating
                    : (t.statusLabels[outfit.status] ?? '')

            const canEdit = outfit.status === 'draft'
            const current = outfit.id === currentOutfitId

            const continueDesign = (): void => {
              selectAppearanceDraft(outfit.id)
              setDesigning(true)
            }

            const openOutfit = (): void => {
              if (canEdit) {
                continueDesign()
              } else {
                onSelectOutfit(outfit.id)
              }
            }

            return (
              <AssetLibraryCard
                description={
                  outfit.description ||
                  (outfit.status === 'ready' &&
                  (outfit.description_status === 'pending' || outfit.description_status === 'processing')
                    ? t.descriptionPending
                    : t.noDescription)
                }
                footer={
                  <>
                    <div className="flex w-full items-center">
                      {current ? (
                        <Badge tone="accent">{t.currentOutfit}</Badge>
                      ) : (
                        <span className="block truncate text-[10px] text-faint">
                          {statusLabel || (outfit.status === 'ready' ? t.saved : '')}
                        </span>
                      )}
                    </div>
                    <button className={BTN_SUBTLE} disabled={busyId === outfit.id} onClick={openOutfit} type="button">
                      {canEdit ? t.actions.continueDesign : t.openDetails}
                    </button>
                    {!current && outfit.status === 'ready' && outfit.fullbody_url ? (
                      <button
                        className={BTN_SUBTLE}
                        disabled={busyId !== null || wardrobeStatus !== 'loaded'}
                        onClick={() => changeOutfit(outfit.id)}
                        type="button"
                      >
                        {t.actions.wear}
                      </button>
                    ) : null}

                    <Disclosure
                      bodyClassName="flex flex-wrap gap-1"
                      className="w-full"
                      summaryClassName="text-[10px] text-muted"
                      title={dict.common.moreActions}
                      variant="inline"
                    >
                      <div className="mt-2 flex flex-wrap gap-1">
                        {outfit.fullbody_url ? (
                          <button
                            aria-label={t.zoomOutfit(outfit.name)}
                            className={CARD_ACTION_CLASS}
                            onClick={() => openMediaViewer({ type: 'image', url: outfit.fullbody_url }, viewId)}
                            title={t.imageAlt}
                            type="button"
                          >
                            <ImageIcon className="size-3.5" />
                          </button>
                        ) : null}
                        {outfit.status === 'ready' && outfit.description_status === 'failed' && (
                          <button
                            aria-label={t.retryDescription}
                            className={CARD_ACTION_CLASS}
                            disabled={busyId !== null || wardrobeStatus !== 'loaded'}
                            onClick={() => completeDescription(outfit.id)}
                            title={outfit.description_error ?? t.retryDescription}
                            type="button"
                          >
                            {t.retryDescription}
                          </button>
                        )}
                        <button
                          aria-label={t.actions.delete}
                          className={cn(CARD_ACTION_CLASS, 'hover:text-danger-fg')}
                          disabled={busyId !== null || Boolean(task) || wardrobeStatus !== 'loaded'}
                          onClick={() => {
                            const current = begin()
                            void confirmAction({
                              title: t.actions.deleteTitle,
                              description: outfit.status === 'ready' ? t.deleteLinkedVisuals(outfit.name) : outfit.name,
                              confirmLabel: t.actions.delete,
                              variant: 'destructive'
                            }).then(confirmed => {
                              if (confirmed && current()) {
                                removeOutfit(outfit.id)
                              }
                            })
                          }}
                          title={t.actions.deleteTitle}
                          type="button"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      </div>
                    </Disclosure>
                  </>
                }
                id={outfit.id}
                key={outfit.id}
                onOpen={openOutfit}
                openLabel={`${t.openDetails}: ${outfit.name}`}
                preview={<LibraryImage alt={outfit.name} url={outfit.fullbody_url} />}
                previewRatio="portrait"
                title={outfit.name}
              />
            )
          })}
        </AssetLibraryGrid>
        {visibleOutfits.length === 0 && wardrobeStatus !== 'error' ? (
          <SettingCard>
            <p className="p-6 text-center text-xs text-muted">
              {wardrobeStatus === 'loading' || wardrobeStatus === 'idle'
                ? t.loading
                : search.searching
                  ? t.emptySearch
                  : t.empty}
            </p>
          </SettingCard>
        ) : null}
      </div>
    </SettingsContent>
  )
}
