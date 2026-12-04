import type React from 'react'
import { useEffect, useState } from 'react'

import { InlineMedia, MediaPreview } from '@/features/media'
import { useResolvedMediaSrc } from '@/features/media'
import { VideoSurface } from '@/features/media'
import { ArrowLeft, ZoomIn } from '@/shared/lib/icons'
import { log } from '@/shared/lib/log'
import { cn } from '@/shared/lib/utils'
import { useStrings } from '@/shared/strings'
import { PortraitLightbox } from '@/ui'
import {
  Badge,
  BTN_PRIMARY,
  BTN_SUBTLE,
  Disclosure,
  ErrorBanner,
  ExpandableText,
  FIELD_LABEL,
  INPUT_CLASS,
  LoadingBlock,
  SettingCard
} from '@/ui'
import type { VisualDetail, VisualJob, VisualJobCommand } from '@protocol'

import {
  activeImageUpgrade,
  isAdvancingVisualState,
  isPendingVisualState,
  latestImageUpgrade
} from '../../../../../shared/visuals'

import { loadVisualDetail } from './library'
import { VisualImportAnalysis } from './visual-import-analysis'
import { VisualJobRow } from './visual-job-row'
import { formatDuration, visualDisplayTitle } from './visual-labels'
import { PlayBadge } from './visual-play-badge'
import { VISUAL_BODY, VISUAL_SECTION } from './visual-text'

export function VisualDetailView({
  busy,
  canPlayDesktopVideoOnce,
  current,
  defaultWallpaper,
  detail,
  detailError,
  onBack,
  onCommand,
  onDelete,
  onPlayOnce,
  onRedo,
  onRetryLoad,
  onSetDefaultWallpaper,
  onUpgrade
}: {
  busy: boolean
  canPlayDesktopVideoOnce: boolean
  current: boolean
  defaultWallpaper: boolean
  detail: VisualDetail | null
  detailError: string | null
  onBack: () => void
  onCommand: (job: VisualJob, command: VisualJobCommand) => void
  onDelete: () => void
  onPlayOnce: () => void
  onRedo: (feedback: string, videoFeedback: string) => void
  onRetryLoad: () => void
  onSetDefaultWallpaper: () => void
  onUpgrade: (description: string) => void
}): React.JSX.Element {
  const dict = useStrings()
  const t = dict.visuals
  const visualId = detail?.id ?? null

  const shouldPoll = Boolean(
    detail &&
    (detail.jobs.some(job => isAdvancingVisualState(job.state)) || isAdvancingVisualState(detail.analysis?.state))
  )

  // 制作或分析在推进时按可见性轮询详情；同一 ID 的在途读取由 store 合并，失败只保留上一份详情。
  useEffect(() => {
    if (!visualId || !shouldPoll) {
      return
    }

    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadVisualDetail(visualId).catch(error_ => log.warn('visuals', 'Detail poll failed', error_))
      }
    }, 3000)

    return () => window.clearInterval(timer)
  }, [shouldPoll, visualId])

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <button className={BTN_SUBTLE} onClick={onBack} type="button">
          <ArrowLeft aria-hidden="true" className="size-3.5" />
          <span>{t.backToList}</span>
        </button>
        {detail?.original_url ? (
          <button className={cn(BTN_SUBTLE, 'ml-auto text-danger-fg')} disabled={busy} onClick={onDelete} type="button">
            {t.delete}
          </button>
        ) : null}
      </div>
      {/* 已读到的详情优先于错误提示：轮询或后台刷新失败不打断阅读。 */}
      {detail ? (
        <VisualDetailContent
          busy={busy}
          canPlayDesktopVideoOnce={canPlayDesktopVideoOnce}
          current={current}
          defaultWallpaper={defaultWallpaper}
          detail={detail}
          key={detail.media_kind}
          onCommand={onCommand}
          onPlayOnce={onPlayOnce}
          onRedo={onRedo}
          onSetDefaultWallpaper={onSetDefaultWallpaper}
          onUpgrade={onUpgrade}
        />
      ) : detailError ? (
        <ErrorBanner message={t.detailLoadFailed} onRetry={onRetryLoad} retryLabel={dict.common.retry} />
      ) : (
        <LoadingBlock label={t.loading} />
      )}
    </div>
  )
}

function VisualDetailContent({
  busy,
  canPlayDesktopVideoOnce,
  current,
  defaultWallpaper,
  detail,
  onCommand,
  onPlayOnce,
  onRedo,
  onSetDefaultWallpaper,
  onUpgrade
}: {
  busy: boolean
  canPlayDesktopVideoOnce: boolean
  current: boolean
  defaultWallpaper: boolean
  detail: VisualDetail
  onCommand: (job: VisualJob, command: VisualJobCommand) => void
  onPlayOnce: () => void
  onRedo: (feedback: string, videoFeedback: string) => void
  onSetDefaultWallpaper: () => void
  onUpgrade: (description: string) => void
}): React.JSX.Element {
  const dict = useStrings()
  const t = dict.visuals
  const [feedback, setFeedback] = useState('')
  const [videoFeedback, setVideoFeedback] = useState('')
  const [upgradeDescription, setUpgradeDescription] = useState('')
  const [showOriginal, setShowOriginal] = useState(Boolean(detail.analysis && !detail.snapshot.source.image_upgrade))
  const [zoom, setZoom] = useState(false)

  const source = detail.snapshot.source
  const title = visualDisplayTitle(detail, t)
  const upgraded = Boolean(source.image_upgrade)
  const analysisPending = !upgraded && isPendingVisualState(detail.analysis?.state)
  const isUpgradedShort = Boolean(upgraded && detail.clip_kind === 'once')
  const upgradeState = detail.image_upgrade_state
  const upgradeJob = upgradeState ? latestImageUpgrade(detail.jobs) : undefined
  const activeUpgrade = Boolean(upgradeJob && activeImageUpgrade(upgradeJob))
  const history = detail.jobs.filter(job => job.id !== upgradeJob?.id)

  const canShowOnDesktop =
    !analysisPending &&
    source.kind !== 'analysis' &&
    (detail.asset_kind === 'scene' || detail.asset_kind === 'cinematic') &&
    source.presentation_approved

  const canSetDefaultWallpaper = canShowOnDesktop && (upgraded || detail.clip_kind !== 'once')

  const canPlayOnce =
    (isUpgradedShort && source.presentation_approved) ||
    (canPlayDesktopVideoOnce && canShowOnDesktop && detail.media_kind === 'video')

  const wallpaperHint = detail.media_kind === 'image' ? t.defaultWallpaperImageHint : t.defaultWallpaperHint
  const originalUrl = upgraded ? null : detail.original_url
  const canCompare = Boolean(originalUrl && originalUrl !== detail.media_url)
  const originalSource = showOriginal && originalUrl ? source : null
  const mediaUrl = showOriginal && originalUrl ? originalUrl : detail.media_url
  const mediaKind = detail.media_kind

  const preview = useResolvedMediaSrc({
    type: 'image',
    url: mediaKind === 'image' ? mediaUrl : ''
  })

  const poster = useResolvedMediaSrc({ type: 'image', url: detail.poster_url ?? '' })
  const size = `${originalSource?.original_width ?? detail.width} × ${originalSource?.original_height ?? detail.height}`

  const duration = formatDuration(originalSource?.original_duration_ms ?? detail.duration_ms, t.seconds)

  const targetDiffers = detail.snapshot.target_width !== detail.width || detail.snapshot.target_height !== detail.height

  const meta = [
    detail.is_opening_image ? t.openingImage : mediaKind === 'video' ? t.mediaKindVideo : t.mediaKindImage,
    t.assetKindLabels[detail.asset_kind],
    upgraded && source.kind === 'scene' ? (isUpgradedShort ? t.clipOnce : t.clipLoop) : null,
    size,
    duration,
    t.versionMark(detail.version),
    targetDiffers ? t.targetSize(detail.snapshot.target_width, detail.snapshot.target_height) : null
  ]
    .filter(Boolean)
    .join(' · ')

  const actionMeta =
    detail.media_kind === 'video' && (source.kind === 'actor' || source.kind === 'cinematic')
      ? `${source.action.clip_kind === 'loop' ? t.clipLoop : t.clipOnce} · ${t.seconds(source.action.duration_seconds)}`
      : null

  // 素材被删除后 ID 置空，冻结来源的名称继续可读，只补一个已删除标记。
  const materialValue = (materialId: string | null, frozenName: string): React.ReactNode =>
    materialId === null ? (
      <>
        {frozenName}
        <Badge className="ml-1.5 align-middle">{t.deletedMark}</Badge>
      </>
    ) : (
      frozenName
    )

  return (
    <>
      <div className="flex items-start gap-2">
        <h2 className="min-w-0 break-words text-[15px] font-semibold leading-6 text-strong">{title}</h2>
        {current ? (
          <Badge className="mt-1 shrink-0" tone="accent">
            {t.currentMark}
          </Badge>
        ) : null}
      </div>

      <SettingCard divided={false}>
        <div className="relative bg-fill-trough">
          <MediaPreview type={mediaKind} url={mediaUrl}>
            {({ failed, onError, onRetry, src, status }) =>
              failed ? (
                <div className="px-4 py-6">
                  {upgraded && detail.input_image_url ? (
                    <InlineMedia alt={title} audioUrl={null} mediaType="image" url={detail.input_image_url} />
                  ) : null}
                  <ErrorBanner
                    message={
                      upgraded && detail.input_image_url ? t.upgradeVideoUnavailable : dict.creation.previewFailed
                    }
                    onRetry={onRetry}
                    retryLabel={dict.creation.retryLoad}
                  />
                </div>
              ) : status === 'loading' ? (
                <div className="grid min-h-[220px] place-items-center">
                  <LoadingBlock label={t.loading} />
                </div>
              ) : mediaKind === 'video' ? (
                <VideoSurface
                  className="mx-auto block max-h-[min(62vh,640px)] w-full"
                  frameClassName="block w-full"
                  onError={onError}
                  poster={poster.status === 'ready' ? poster.src : undefined}
                  src={src}
                />
              ) : (
                <button
                  aria-label={t.zoomImage}
                  className="group block w-full cursor-zoom-in"
                  onClick={() => {
                    if (preview.status === 'ready') {
                      setZoom(true)
                    }
                  }}
                  type="button"
                >
                  <span className="relative mx-auto block w-fit max-w-full">
                    <img
                      alt={title}
                      className="block max-h-[min(62vh,640px)] w-auto max-w-full object-contain"
                      onError={onError}
                      src={src}
                    />
                    <span className="absolute bottom-2 right-2 rounded-full bg-black/50 p-1.5 text-white opacity-80 transition group-hover:opacity-100">
                      <ZoomIn aria-hidden="true" className="size-4" />
                    </span>
                  </span>
                </button>
              )
            }
          </MediaPreview>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line-hairline px-4 py-2.5">
          <p className="text-[11px] text-faint">{t.previewNote}</p>
          {canCompare ? (
            <button
              aria-pressed={showOriginal}
              className={BTN_SUBTLE}
              onClick={() => setShowOriginal(value => !value)}
              type="button"
            >
              {showOriginal ? t.showProcessed : t.showOriginal}
            </button>
          ) : null}
          {canPlayOnce ? (
            <button className={BTN_SUBTLE} disabled={busy} onClick={onPlayOnce} type="button">
              {t.playOnce}
            </button>
          ) : null}
        </div>
      </SettingCard>

      <p className="text-[11px] leading-relaxed text-muted">{meta}</p>

      {upgradeState === 'available' && !activeUpgrade ? (
        <Disclosure hint={t.upgradeHint} title={t.upgradeTitle}>
          <form
            className="space-y-2"
            onSubmit={event => {
              event.preventDefault()
              onUpgrade(upgradeDescription)
            }}
          >
            <label className="block">
              <span className={FIELD_LABEL}>{t.upgradeDescription}</span>
              <textarea
                className={`${INPUT_CLASS} min-h-16`}
                disabled={busy}
                maxLength={2000}
                onChange={event => setUpgradeDescription(event.currentTarget.value)}
                value={upgradeDescription}
              />
            </label>
            <button className={BTN_PRIMARY} disabled={busy} type="submit">
              {t.upgradeSubmit}
            </button>
          </form>
        </Disclosure>
      ) : upgradeState === 'analysis_required' ? (
        <p className={VISUAL_BODY}>{t.upgradeAnalysisRequired}</p>
      ) : null}
      {upgradeJob ? (
        <SettingCard divided={false}>
          <VisualJobRow busy={busy} job={upgradeJob} onCommand={command => onCommand(upgradeJob, command)} t={t} />
        </SettingCard>
      ) : null}

      {detail.input_image_url && !upgraded ? (
        <Disclosure title={t.openingImage} variant="panel">
          <InlineMedia alt={t.openingImage} audioUrl={null} mediaType="image" url={detail.input_image_url} />
        </Disclosure>
      ) : null}

      {detail.description ? (
        <ExpandableText
          action="button"
          className={VISUAL_BODY}
          collapseLabel={t.collapse}
          expandLabel={t.expand}
          lines={4}
          text={detail.description}
        />
      ) : null}

      {defaultWallpaper || (detail.asset_kind !== 'actor' && source.kind !== 'analysis') ? (
        <SettingCard divided={false}>
          <div className="flex flex-wrap items-center justify-between gap-3 p-3">
            <div className="min-w-0">
              <p className="text-xs font-medium text-strong">{t.defaultWallpaperTitle}</p>
              <p className="mt-1 text-[11px] leading-relaxed text-muted">
                {canSetDefaultWallpaper || defaultWallpaper ? wallpaperHint : t.defaultWallpaperUnavailable}
              </p>
              {canSetDefaultWallpaper && !defaultWallpaper && source.kind === 'cinematic' ? (
                <p className="text-[11px] leading-relaxed text-muted">{t.defaultWallpaperOutfitHint}</p>
              ) : null}
            </div>
            <button
              className={defaultWallpaper ? BTN_SUBTLE : BTN_PRIMARY}
              disabled={busy || (!canSetDefaultWallpaper && !defaultWallpaper)}
              onClick={onSetDefaultWallpaper}
              type="button"
            >
              {defaultWallpaper ? t.clearDefaultWallpaper : t.setDefaultWallpaper}
            </button>
          </div>
        </SettingCard>
      ) : null}

      {!activeUpgrade && (!detail.analysis || upgraded) && source.kind !== 'analysis' ? (
        <Disclosure hint={upgraded ? t.upgradeRedoHint : t.redoHint} title={t.redoTitle} variant="panel">
          <div className="space-y-2">
            {!upgraded ? (
              <label className="block">
                <span className={FIELD_LABEL}>{t.feedbackLabel}</span>
                <textarea
                  className={`${INPUT_CLASS} min-h-16`}
                  onChange={event => setFeedback(event.currentTarget.value)}
                  value={feedback}
                />
              </label>
            ) : null}
            {detail.media_kind === 'video' ? (
              <label className="block">
                <span className={FIELD_LABEL}>{t.videoFeedbackLabel}</span>
                <textarea
                  className={`${INPUT_CLASS} min-h-16`}
                  onChange={event => setVideoFeedback(event.currentTarget.value)}
                  value={videoFeedback}
                />
              </label>
            ) : null}
            <button
              className={BTN_PRIMARY}
              disabled={busy}
              onClick={() => onRedo(feedback, videoFeedback)}
              type="button"
            >
              {t.redoSubmit}
            </button>
          </div>
        </Disclosure>
      ) : null}

      <FactSection title={t.sourceTitle}>
        <div className="rounded-xl border border-line-hairline bg-fill-faint p-3">
          {source.kind === 'analysis' ? (
            <dl className="space-y-2">
              <SourceRow label={t.composer.original} value={source.original_filename} />
            </dl>
          ) : source.kind === 'scene' ? (
            <dl className="space-y-2">
              <SourceRow
                label={t.sourceScene}
                value={materialValue(detail.scene_id, source.scene.title || t.untitledScene)}
              />
            </dl>
          ) : (
            <>
              <dl className="space-y-2">
                <SourceRow label={t.sourceOutfit} value={materialValue(detail.outfit_id, source.outfit.name)} />
                {source.kind === 'cinematic' ? (
                  <SourceRow
                    label={t.sourceScene}
                    value={materialValue(detail.scene_id, source.scene.title || t.untitledScene)}
                  />
                ) : null}
                <SourceRow
                  label={t.sourceAction}
                  value={
                    <>
                      {materialValue(detail.action_id, source.action.name)}
                      {actionMeta ? <span className="ml-1.5 text-[11px] text-faint">{actionMeta}</span> : null}
                    </>
                  }
                />
              </dl>
              {source.action.motion_description ? (
                <p className="mt-3 whitespace-pre-wrap border-t border-line-hairline pt-2 text-[12px] leading-relaxed text-faint">
                  {source.action.motion_description}
                </p>
              ) : null}
            </>
          )}
        </div>
      </FactSection>

      <AutoPlayGuidance detail={detail} />
      {detail.analysis ? <VisualImportAnalysis job={detail.analysis} visualId={detail.id} /> : null}

      {history.length > 0 ? (
        <Disclosure title={t.jobsHistoryTitle} variant="panel">
          <SettingCard divided>
            {history.map(job => (
              <VisualJobRow busy={busy} job={job} key={job.id} onCommand={command => onCommand(job, command)} t={t} />
            ))}
          </SettingCard>
        </Disclosure>
      ) : null}

      {zoom && preview.status === 'ready' ? (
        <PortraitLightbox name={title} onClose={() => setZoom(false)} url={preview.src} />
      ) : null}
    </>
  )
}

function AutoPlayGuidance({ detail }: { detail: VisualDetail }): React.JSX.Element {
  const t = useStrings().visuals
  const [open, setOpen] = useState(!detail.auto_playable)
  const blocks = detail.auto_play_blocks

  useEffect(() => {
    setOpen(!detail.auto_playable)
  }, [detail.auto_playable, detail.id, detail.version])

  return (
    <FactSection title={t.eligibilityTitle}>
      <div className="space-y-2">
        <PlayBadge label={detail.auto_playable ? t.autoPlayOn : t.autoPlayOff} playable={detail.auto_playable} />
        <p className={VISUAL_BODY}>{detail.auto_playable ? t.autoPlayReadyHint : t.autoPlayHint}</p>
        <Disclosure
          chevron
          onOpenChange={setOpen}
          open={open}
          title={detail.auto_playable ? t.autoPlayMeaningTitle : t.autoPlayNextTitle}
          variant="inline"
        >
          <div className="space-y-3">
            <p className={VISUAL_BODY}>{t.autoPlayMeaning}</p>
            {!detail.auto_playable ? (
              <div className="space-y-2">
                <p className="text-[12px] font-medium text-strong">{t.autoPlayNextTitle}</p>
                {blocks.length > 0 ? (
                  <ol className="list-inside list-decimal space-y-2 text-[12px] leading-relaxed text-muted">
                    {blocks.map(block => (
                      <li key={`${block.code}:${block.reason}`}>
                        <span className="font-medium text-body">{t.autoPlayBlockTitles[block.code]}</span>
                        {`：${block.reason}`}
                        <span className="block pl-5 text-faint">{t.autoPlayBlockSteps[block.next_step]}</span>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className={VISUAL_BODY}>{t.autoPlayBlockSteps.none}</p>
                )}
                {detail.snapshot.review_reason ? (
                  <Disclosure chevron title={t.autoPlayReview} variant="inline">
                    <p className="whitespace-pre-wrap text-[12px] leading-relaxed text-muted">
                      {detail.snapshot.review_reason}
                    </p>
                  </Disclosure>
                ) : null}
              </div>
            ) : null}
          </div>
        </Disclosure>
      </div>
    </FactSection>
  )
}

function FactSection({ title, children }: { title: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <section className="min-w-0">
      <div className="flex items-center gap-2 border-b border-line-hairline pb-1.5">
        <span aria-hidden="true" className="h-3.5 w-0.5 rounded-full bg-accent" />
        <h3 className={VISUAL_SECTION}>{title}</h3>
      </div>
      <div className="mt-3">{children}</div>
    </section>
  )
}

function SourceRow({ label, value }: { label: string; value: React.ReactNode }): React.JSX.Element {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-3">
      <dt className="w-20 shrink-0 text-[12px] text-faint">{label}</dt>
      <dd className="min-w-0 flex-1 break-words text-[12px] leading-relaxed text-strong">{value}</dd>
    </div>
  )
}
