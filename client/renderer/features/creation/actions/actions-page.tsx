import { useStore } from '@nanostores/react'
import type React from 'react'
import { useEffect, useRef, useState } from 'react'

import { $appNavigationRevision, $appNavigationTarget } from '@/app/navigation/app-navigation'
import { RENDERER_TIMINGS } from '@/shared/constants'
import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { useAsyncLoader } from '@/shared/hooks/use-async-loader'
import { usePanelAction } from '@/shared/hooks/use-panel-action'
import { useRememberedScroll } from '@/shared/hooks/use-remembered-scroll'
import { captureAuthScope } from '@/shared/lib/authed-api'
import { failureText } from '@/shared/lib/ipc-error'
import { cn } from '@/shared/lib/utils'
import { $auth } from '@/shared/store/auth'
import { useStrings } from '@/shared/strings'
import {
  BTN_DANGER,
  BTN_GHOST,
  BTN_PRIMARY,
  BTN_SUBTLE,
  CapsuleTabs,
  confirmAction,
  CreationFeedback,
  CreationSteps,
  EmptyState,
  ErrorBanner,
  FIELD_LABEL,
  INPUT_CLASS,
  LoadingBlock,
  OverflowMenu,
  OverflowMenuAction,
  Pager,
  SettingCard,
  SettingsContent
} from '@/ui'
import { LibraryToolbar } from '@/ui/asset-library-header'
import type { ActionComposerSnapshot } from '@ipc/contracts'
import type { ActionDefinition, ActionLibraryGroup, ActionMediaListResponse } from '@protocol'

import { composeDescribedInput } from '../../../../../shared/described-input'
import { $visualsPresentation, visualsApi } from '../visuals'
import { $currentOutfit, hydrateWardrobe } from '../wardrobe'

import { $actionsUi, updateActionsComposer, updateActionsLibrary } from './actions-state'
import {
  actionGroups,
  createAction,
  deleteAction,
  interpretAction,
  onActionEvent,
  readAction,
  retryActionReview,
  updateAction
} from './actions-store'

const EMPTY_COMPOSER: ActionComposerSnapshot = {
  actionId: null,
  expectedUpdatedAt: null,
  description: '',
  refinement: '',
  preview: null
}

function ActionMediaPanel({ actionId }: { actionId: string }): React.JSX.Element {
  const { actions: t, visuals: visualsLabels, common } = useStrings()
  const previous = useRef<ActionMediaListResponse | null>(null)

  const { data, error, isLoading, reload } = useAsyncLoader(async () => {
    const current = previous.current
    const page = await visualsApi.listActionMedia(actionId, current?.next_cursor ?? undefined)
    previous.current = current ? { ...page, media: [...current.media, ...page.media] } : page

    return previous.current
  })

  if (!data && isLoading) {
    return <LoadingBlock label={t.mediaLoading} />
  }

  if (!error && data?.media.length === 0) {
    return <p className="text-[11px] text-faint">{t.mediaEmpty}</p>
  }

  return (
    <div className="rounded-lg border border-line-hairline bg-fill-faint p-2">
      <p className="mb-1 text-[11px] font-medium text-muted">{t.mediaTitle}</p>
      <div className="flex flex-col gap-1">
        {data?.media.map(entry => (
          <div className="flex flex-wrap items-center gap-1 text-[11px] text-muted" key={entry.visual_id}>
            {entry.title && <strong className="min-w-0 truncate">{entry.title}</strong>}
            <span>{visualsLabels.assetKindLabels[entry.asset_kind]}</span>
            <span>{entry.media_kind === 'video' ? visualsLabels.mediaKindVideo : visualsLabels.mediaKindImage}</span>
            {entry.stage_ready ? (
              <span className="text-accent">{t.mediaStageReady}</span>
            ) : (
              <span>{t.mediaStageUnavailable}</span>
            )}
            <span>{entry.outfit_name || t.mediaOutfitUnknown}</span>
            <span>v{entry.version}</span>
          </div>
        ))}
      </div>
      {error != null ? (
        <ErrorBanner message={t.mediaLoadFailed} onRetry={reload} retryLabel={common.retry} />
      ) : (
        <Pager busy={isLoading} hasMore={!!data?.next_cursor} mode="more" onLoadMore={reload} />
      )}
    </div>
  )
}

export function ActionsPage(): React.JSX.Element {
  const auth = useStore($auth)

  return <ActionsPageContent key={auth.kind === 'authenticated' ? auth.snapshot.sessionId : auth.kind} />
}

function ActionsPageContent(): React.JSX.Element {
  const dict = useStrings()
  const t = dict.actions
  const studio = dict.studio
  const auth = useStore($auth)
  const navigationTarget = useStore($appNavigationTarget)
  const navigationRevision = useStore($appNavigationRevision)
  const focusActionId = navigationTarget.focus.page === 'creation' ? navigationTarget.focus.actionId : undefined
  const { composer, group = 'in_library', query = '' } = useStore($actionsUi)
  const setGroup = (next: ActionLibraryGroup): void => updateActionsLibrary({ group: next })
  const setQuery = (next: string): void => updateActionsLibrary({ query: next })
  const [focusTarget, setFocusTarget] = useState<ActionDefinition | null>(null)
  const [focusError, setFocusError] = useState<string | null>(null)
  const focusConsumedRef = useRef(-1)
  // 焦点行滚动定位只做一次：列表重挂载或刷新后不再把用户拉回该行。
  const focusScrolledRef = useRef<string | null>(null)
  const library = actionGroups[group]
  const snapshot = useStore(library.state)
  const changing = snapshot.query !== query
  const loading = changing || snapshot.status === 'idle' || snapshot.status === 'loading'
  const actions = changing ? [] : snapshot.rows
  const error = !changing && snapshot.status === 'error'
  const scrollRef = useRememberedScroll(`creation.actions.${group}`, actions.length > 0 && !focusActionId, query)
  const begin = useAsyncGuard()
  const [interpreting, setInterpreting] = useState(false)
  const [composerError, setComposerError] = useState('')

  // 消费动作定位焦点：清掉会滤掉目标的搜索，读取该动作并切到它所在的分组；
  // 依赖导航修订，重复点击同一条提醒仍会重新定位；已删除的动作给出提示。
  useEffect(() => {
    if (focusConsumedRef.current === navigationRevision) {
      return
    }

    focusConsumedRef.current = navigationRevision
    const actionId = navigationTarget.focus.page === 'creation' ? navigationTarget.focus.actionId : undefined

    // 重复点击同一条提醒也重新滚动定位一次。
    focusScrolledRef.current = null
    setFocusTarget(null)
    setFocusError(null)

    if (!actionId) {
      return
    }

    updateActionsLibrary({ query: '' })
    const scope = captureAuthScope()
    void readAction(actionId)
      .then(action => {
        if (scope?.() && focusConsumedRef.current === navigationRevision) {
          setFocusTarget(action)
          updateActionsLibrary({ group: action.status === 'approved' ? 'in_library' : 'not_in_library' })
        }
      })
      .catch(error => {
        if (scope?.() && focusConsumedRef.current === navigationRevision) {
          setFocusError(failureText(error, t.loadFailed))
        }
      })
  }, [navigationRevision, navigationTarget, t.loadFailed])
  const { run, busy, busyKey } = usePanelAction()
  const defaultOutfit = useStore($currentOutfit)
  const presentation = useStore($visualsPresentation)

  const [expanded, setExpanded] = useState<string | null>(null)

  const stageKey = JSON.stringify([
    presentation?.static_presentation?.identity_hash ?? presentation?.composition?.identity_hash,
    presentation?.static_presentation?.outfit?.content_hash ?? presentation?.composition?.outfit_material?.content_hash,
    presentation?.target_width,
    presentation?.target_height
  ])

  useEffect(() => {
    if (auth.kind === 'authenticated') {
      void hydrateWardrobe()
    }
  }, [auth])

  useEffect(() => {
    if (auth.kind !== 'authenticated') {
      return
    }

    const timer = setTimeout(() => void library.read(query), RENDERER_TIMINGS.actionSearchDebounceMs)

    return () => clearTimeout(timer)
  }, [auth, library, query])

  const hasPendingReview = actions.some(action => action.status === 'pending' || action.status === 'reviewing')

  useEffect(() => {
    if (!hasPendingReview || loading) {
      return
    }

    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        onActionEvent()
      }
    }, RENDERER_TIMINGS.actionReviewPollMs)

    return () => clearInterval(timer)
  }, [hasPendingReview, loading])

  const makeClip = (action: ActionDefinition): void => {
    if (!defaultOutfit) {
      return
    }

    void run(
      () =>
        visualsApi.create({
          asset_kind: 'actor',
          media_kind: 'video',
          outfit_id: defaultOutfit.id,
          action_id: action.id,
          requirements: ''
        }),
      { failure: t.makeClipFailed, success: t.makeClipDone, key: `clip:${action.id}` }
    )
  }

  const interpret = async (): Promise<void> => {
    if (!composer || interpreting) {
      return
    }

    const description = composeDescribedInput(composer.description, composer.refinement)

    if (!description) {
      return
    }

    if (Array.from(description).length > 1000) {
      setComposerError(studio.descriptionLimit(1000))

      return
    }

    const live = begin()
    const accept = () => live() && $actionsUi.get().composer === composer
    setInterpreting(true)
    setComposerError('')

    try {
      const result = await interpretAction(description, composer.actionId ?? undefined)

      if (!accept()) {
        return
      }

      const { draft, summary, details, expected_updated_at } = result
      updateActionsComposer({
        ...composer,
        description,
        refinement: '',
        preview: { draft, summary, details },
        expectedUpdatedAt: expected_updated_at
      })
    } catch (failure) {
      if (accept()) {
        setComposerError(failureText(failure, studio.interpretFailed))
      }
    } finally {
      if (live()) {
        setInterpreting(false)
      }
    }
  }

  const save = (): void => {
    if (!composer?.preview || composer.refinement.trim() || busyKey !== null) {
      return
    }

    const { actionId, expectedUpdatedAt, preview } = composer
    const scope = captureAuthScope()
    void run(
      () => {
        if (!actionId) {
          return createAction(preview.draft)
        }

        if (!expectedUpdatedAt) {
          throw new Error(studio.invalidated)
        }

        return updateAction(actionId, preview.draft, expectedUpdatedAt)
      },
      { failure: t.saveFailed, key: 'save' }
    ).then(action => {
      if (action && scope?.() && $actionsUi.get().composer === composer) {
        updateActionsComposer(null)
        setGroup(action.status === 'approved' ? 'in_library' : 'not_in_library')
        setQuery('')
      }
    })
  }

  const remove = (action: ActionDefinition): void => {
    const live = begin()
    void confirmAction({
      title: t.deleteTitle,
      description: action.name,
      confirmLabel: t.deleteLabel,
      variant: 'destructive'
    }).then(confirmed => {
      if (!confirmed || !live()) {
        return
      }

      void run(
        async () => {
          await deleteAction(action.id)

          if ($actionsUi.get().composer?.actionId === action.id) {
            updateActionsComposer(null)
          }

          if (live() && focusTarget?.id === action.id) {
            setFocusTarget(null)
          }
        },
        { failure: t.deleteFailed, key: `delete:${action.id}` }
      )
    })
  }

  const retryReview = (action: ActionDefinition): void => {
    void run(() => retryActionReview(action), { failure: t.retryFailed, key: `retry:${action.id}` })
  }

  const openEditor = (action: ActionDefinition): void => {
    setComposerError('')
    updateActionsComposer({ ...EMPTY_COMPOSER, actionId: action.id })
  }

  const focusRowRef = (node: HTMLDivElement | null): void => {
    if (node && focusActionId && focusScrolledRef.current !== focusActionId) {
      focusScrolledRef.current = focusActionId
      node.scrollIntoView({ block: 'center' })
    }
  }

  return (
    <SettingsContent scrollRef={scrollRef}>
      {focusError && <ErrorBanner message={focusError} />}
      <div className="mb-3">
        <CapsuleTabs
          ariaLabel={t.title}
          onChange={setGroup}
          options={[
            { value: 'in_library', label: t.inLibrary },
            { value: 'not_in_library', label: t.notInLibrary }
          ]}
          value={group}
        />
      </div>
      <div className="mb-3">
        <LibraryToolbar
          createDisabled={busy || busyKey !== null}
          createLabel={t.create}
          onCreate={() => {
            setComposerError('')
            updateActionsComposer({ ...EMPTY_COMPOSER })
          }}
          onQueryChange={setQuery}
          query={query}
          searchLabel={t.searchAria}
        />
      </div>
      {error && (
        <ErrorBanner message={t.loadFailed} onRetry={() => void library.read(query)} retryLabel={dict.common.retry} />
      )}
      {focusTarget && !composer && !actions.some(action => action.id === focusTarget.id) && (
        <SettingCard className="mb-3">
          <div className="flex flex-col gap-2 p-4">
            <span className="text-sm font-medium text-strong">{focusTarget.name}</span>
            <span className="text-[11px] text-faint">{t.statusLabels[focusTarget.status]}</span>
            {focusTarget.source !== 'preset' && focusTarget.status !== 'approved' && (
              <button className={BTN_SUBTLE} onClick={() => openEditor(focusTarget)} type="button">
                {t.edit}
              </button>
            )}
          </div>
        </SettingCard>
      )}
      {composer && (
        <SettingCard className="mb-3">
          <div className="flex flex-col gap-3 p-4">
            <h3 className="text-sm font-medium">{composer.actionId ? studio.actionEditTitle : t.create}</h3>
            <CreationSteps
              labels={[studio.steps.describe, studio.steps.confirm, studio.actionSave]}
              step={composer.preview ? 2 : 1}
            />
            {composerError && <p className="text-[11px] text-danger-fg">{composerError}</p>}
            {!composer.preview && (
              <label className="block">
                <span className={FIELD_LABEL}>{studio.actionCreate}</span>
                <textarea
                  className={`${INPUT_CLASS} min-h-20`}
                  maxLength={1000}
                  onChange={event =>
                    updateActionsComposer(current =>
                      current ? { ...current, description: event.currentTarget.value } : current
                    )
                  }
                  value={composer.description}
                />
              </label>
            )}
            {composer.preview && (
              <div className="space-y-2">
                <p className="text-sm font-semibold text-strong">{composer.preview.summary}</p>
                <dl className="grid gap-1 text-xs text-muted">
                  {composer.preview.details.map(item => (
                    <div className="flex gap-2" key={`${item.label}:${item.value}`}>
                      <dt className="shrink-0 text-faint">{item.label}</dt>
                      <dd className="min-w-0 break-words">{item.value}</dd>
                    </div>
                  ))}
                </dl>
                <label className="block">
                  <span className={FIELD_LABEL}>{studio.refineLabel}</span>
                  <input
                    className={INPUT_CLASS}
                    disabled={busyKey === 'save'}
                    onChange={event =>
                      updateActionsComposer(current =>
                        current ? { ...current, refinement: event.currentTarget.value } : current
                      )
                    }
                    placeholder={studio.refinePlaceholder}
                    value={composer.refinement}
                  />
                </label>
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <button
                className={BTN_PRIMARY}
                disabled={
                  interpreting ||
                  busyKey !== null ||
                  Boolean(composer.preview && composer.refinement.trim()) ||
                  (!composer.preview && !composeDescribedInput(composer.description, composer.refinement))
                }
                onClick={() => (composer.preview ? save() : void interpret())}
                type="button"
              >
                {interpreting ? studio.describing : composer.preview ? studio.actionSave : studio.describe}
              </button>
              {composer.preview && (
                <button
                  className={BTN_SUBTLE}
                  disabled={interpreting || busyKey !== null}
                  onClick={() => void interpret()}
                  type="button"
                >
                  {studio.refine}
                </button>
              )}
              <button className={BTN_GHOST} onClick={() => updateActionsComposer(null)} type="button">
                {t.cancel}
              </button>
              {composer.actionId && (
                <button
                  className={BTN_DANGER}
                  disabled={busyKey !== null}
                  onClick={() => {
                    const id = composer.actionId
                    const target = actions.find(action => action.id === id)

                    if (target) {
                      remove(target)
                    } else if (id) {
                      const live = begin()
                      void run(() => readAction(id), { failure: t.loadFailed, key: 'read' }).then(action => {
                        if (action && live() && $actionsUi.get().composer === composer) {
                          remove(action)
                        }
                      })
                    }
                  }}
                  type="button"
                >
                  {t.deleteLabel}
                </button>
              )}
            </div>
          </div>
        </SettingCard>
      )}
      {error && actions.length === 0 ? null : loading && actions.length === 0 ? (
        <LoadingBlock label={t.loading} />
      ) : actions.length === 0 ? (
        <EmptyState
          description={query ? t.emptySearch : group === 'in_library' ? t.empty : t.emptyUnlisted}
          title={t.title}
        />
      ) : (
        <SettingCard divided={false}>
          {actions.map(action => (
            <div
              className={cn(
                'flex flex-col gap-2 border-b border-line-hairline p-4 last:border-b-0',
                action.id === focusActionId && 'rounded-lg bg-fill-faint'
              )}
              key={action.id}
              ref={action.id === focusActionId ? focusRowRef : undefined}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-strong">{action.name}</span>
                <span className="text-[11px] text-faint">
                  {`${action.clip_kind === 'loop' ? t.clipLoop : t.clipOnce} · ${action.duration_seconds}${t.durationSuffix} · ${
                    t.motionIntensities[action.motion_intensity]
                  } · ${action.source === 'preset' ? t.builtin : t.custom}`}
                </span>
              </div>
              <p className="whitespace-pre-wrap text-xs text-muted">{action.motion_description}</p>
              {group === 'not_in_library' && (
                <CreationFeedback
                  description={
                    action.review_reason
                      ? `${t.reviewReasonLabel}：${action.review_reason}`
                      : t.motionIntensities[action.motion_intensity]
                  }
                  state={
                    action.status === 'failed' || action.status === 'rejected'
                      ? 'error'
                      : action.status === 'deferred'
                        ? 'waiting'
                        : 'review'
                  }
                  title={t.statusLabels[action.status]}
                />
              )}
              <div className="flex flex-wrap items-center gap-2">
                {group === 'in_library' && defaultOutfit && action.status === 'approved' && (
                  <button
                    className={BTN_SUBTLE}
                    disabled={busyKey !== null}
                    onClick={() => makeClip(action)}
                    type="button"
                  >
                    {busyKey === `clip:${action.id}` ? t.makeClipBusy : t.makeClip}
                  </button>
                )}
                <button
                  aria-expanded={expanded === action.id}
                  className={BTN_GHOST}
                  disabled={busyKey !== null}
                  onClick={() => setExpanded(previous => (previous === action.id ? null : action.id))}
                  type="button"
                >
                  {expanded === action.id ? t.mediaHide : t.mediaShow}
                </button>
                {(action.source !== 'preset' || action.status === 'failed' || action.status === 'deferred') && (
                  <OverflowMenu className="ml-auto" label={dict.common.moreActions}>
                    {action.source !== 'preset' && (
                      <OverflowMenuAction
                        disabled={busyKey !== null || action.status === 'pending' || action.status === 'reviewing'}
                        label={t.edit}
                        onClick={() => openEditor(action)}
                      />
                    )}
                    {(action.status === 'failed' || action.status === 'deferred') && (
                      <OverflowMenuAction
                        disabled={busyKey !== null}
                        label={t.retry}
                        onClick={() => retryReview(action)}
                      />
                    )}
                    {action.source !== 'preset' && (
                      <OverflowMenuAction
                        danger
                        disabled={busyKey !== null}
                        label={t.deleteLabel}
                        onClick={() => remove(action)}
                      />
                    )}
                  </OverflowMenu>
                )}
              </div>
              {expanded === action.id && <ActionMediaPanel actionId={action.id} key={stageKey} />}
            </div>
          ))}
        </SettingCard>
      )}
      <Pager
        busy={loading}
        className="mt-3"
        hasMore={!changing && !!snapshot.nextCursor}
        mode="more"
        onLoadMore={() => void library.read(query, true)}
      />
    </SettingsContent>
  )
}
