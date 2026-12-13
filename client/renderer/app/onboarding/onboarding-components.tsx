import { useStore } from '@nanostores/react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import { $regenFeedback, MAX_IMAGE_DESCRIPTION } from '@/features/character'
import { DeferredMedia, useResolvedMediaSrc } from '@/features/media'
import { useDialogFocus } from '@/shared/hooks/use-dialog-focus'
import { usePointerDrag } from '@/shared/hooks/use-pointer-drag'
import { Check, RefreshCw } from '@/shared/lib/icons'
import { probeInteractiveRegions, useInteractiveRegion } from '@/shared/lib/interactive-regions'
import { cn } from '@/shared/lib/utils'
import { useStrings } from '@/shared/strings'
import { BTN_SUBTLE, CreationFeedback, INPUT_CLASS, SURFACE_OVERLAY } from '@/ui'
import { ImageLightboxButton } from '@/ui/image-lightbox-button'

import styles from './onboarding.module.css'
import type { OnboardingPortrait } from './use-onboarding-portrait'

export const ONBOARDING_PRIMARY_BUTTON =
  'inline-flex min-h-10 items-center justify-center gap-2 rounded-xl bg-accent px-4 py-2 text-sm font-medium text-on-accent transition hover:bg-accent/85 disabled:pointer-events-none disabled:opacity-40'

export function OnboardingProgress({ step }: { step: number }): React.JSX.Element {
  const dict = useStrings()
  const t = dict.onboarding

  return (
    <ol aria-label={t.progressAria} className={styles.progress} data-onboarding-drag-handle="">
      {[t.steps.meet, t.steps.confirm, t.steps.voice, t.steps.environment, dict.settings.memory.profile.title].map(
        (label, index) => (
          <li
            aria-current={step === index ? 'step' : undefined}
            className={styles.step}
            data-state={step === index ? 'current' : step > index ? 'complete' : 'upcoming'}
            key={label}
          >
            <span aria-hidden="true" className={styles.stepMarker}>
              {step > index ? <Check className="size-3.5" /> : index + 1}
            </span>
            <span className={styles.stepLabel}>{label}</span>
          </li>
        )
      )}
    </ol>
  )
}

interface PortraitProps {
  portrait: OnboardingPortrait
  blocked: boolean
}

function PortraitOption({ portrait, blocked, index }: PortraitProps & { index: number }) {
  const t = useStrings()
  const entry = portrait.entries[index]
  const selected = portrait.preview?.id === entry.id
  const image = useResolvedMediaSrc({ type: 'image', url: selected ? '' : entry.asset_url })
  const src = selected ? portrait.preview?.url : image.src
  const failed = !selected && image.status === 'failed'
  const label = t.ui.lightbox.galleryImage(index + 1)

  return (
    <button
      aria-busy={!selected && image.status === 'loading'}
      aria-label={failed ? `${t.creation.retryLoad} ${label}` : label}
      aria-pressed={selected}
      className={cn(
        'grid size-full place-items-center overflow-hidden rounded-md border bg-fill-faint text-muted transition',
        selected ? 'border-accent' : 'border-line-hairline opacity-70 hover:opacity-100 focus-visible:opacity-100'
      )}
      disabled={blocked || selected || image.status === 'loading'}
      onClick={failed ? image.onRetry : () => portrait.choose(entry.id)}
      type="button"
    >
      {src ? (
        <img alt="" className="size-full object-cover" onError={selected ? undefined : image.onError} src={src} />
      ) : failed ? (
        <RefreshCw size={15} />
      ) : null}
    </button>
  )
}

function PortraitHistory({ portrait, blocked }: PortraitProps) {
  const { entries, preview, historyError, retryHistory } = portrait
  const dict = useStrings()
  const strip = useRef<HTMLDivElement>(null)
  const selected = entries.findIndex(item => item.id === preview?.id)

  useLayoutEffect(() => {
    const list = strip.current
    const item = list?.children[selected]

    if (list && item) {
      const bounds = list.getBoundingClientRect()
      const rect = item.getBoundingClientRect()

      if (rect.left < bounds.left || rect.right > bounds.right) {
        list.scrollLeft += rect.left - bounds.left + (rect.width - bounds.width) / 2
      }
    }
  }, [selected, entries.length])

  return (
    <>
      {!!historyError && (
        <div className="flex flex-wrap items-center justify-center gap-2 text-xs text-danger-fg" role="alert">
          {dict.onboarding.portraitHistoryFailed}
          <button className={BTN_SUBTLE} onClick={retryHistory} type="button">
            {dict.common.retry}
          </button>
        </div>
      )}
      {entries.length > 1 && (
        <div
          aria-label={dict.onboarding.avatarLabel}
          className="flex max-w-full gap-1.5 overflow-x-auto py-1"
          ref={strip}
          role="group"
          tabIndex={0}
        >
          {entries.map((entry, index) => (
            <DeferredMedia className="block size-10 shrink-0" key={entry.id}>
              <PortraitOption blocked={blocked} index={index} portrait={portrait} />
            </DeferredMedia>
          ))}
        </div>
      )}
    </>
  )
}

export function PortraitPanel({
  blocked,
  name,
  onPreviewReady,
  portrait
}: PortraitProps & {
  name: string
  onPreviewReady: (preview: OnboardingPortrait['preview']) => void
}): React.JSX.Element {
  const url = portrait.preview?.url
  const dict = useStrings()
  const t = dict.onboarding
  const [failedUrl, setFailedUrl] = useState<string | null>(null)

  return (
    <div className="flex flex-col items-center gap-2">
      {url ? (
        <div className="group relative">
          <ImageLightboxButton
            ariaLabel={t.zoomAria}
            className="block cursor-zoom-in overflow-hidden rounded-xl border-0 bg-transparent p-0"
            name={name}
            url={url}
          >
            <img
              alt={name}
              className={styles.avatar}
              key={portrait.preview?.revision}
              onError={() => {
                setFailedUrl(url)
                onPreviewReady(null)
              }}
              onLoad={() => {
                setFailedUrl(null)
                onPreviewReady(portrait.preview)
              }}
              src={url}
            />
          </ImageLightboxButton>
        </div>
      ) : (
        <div
          className={`${styles.avatar} grid place-items-center rounded-xl bg-fill-faint text-center text-[10px] text-faint`}
        >
          —
        </div>
      )}
      <PortraitHistory blocked={blocked} portrait={portrait} />
      {url && failedUrl === url && !portrait.issue && (
        <CreationFeedback
          actions={
            <button
              className={BTN_SUBTLE}
              disabled={blocked}
              onClick={() => void portrait.generate('reload')}
              type="button"
            >
              {dict.creation.retryLoad}
            </button>
          }
          state="error"
          title={dict.creation.imageLoadFailed}
        />
      )}
    </div>
  )
}

const DRAG_THRESHOLD = 6

// 拖拽只重渲染容器，children 中的表单保持稳定；命中仅覆盖可见卡片。
export function DraggableDialog({ children }: { children: React.ReactNode }): React.JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null)
  const [dialogOffset, setDialogOffset] = useState({ dx: 0, dy: 0 })

  const dict = useStrings()
  useInteractiveRegion('onboarding', containerRef)
  useDialogFocus(containerRef, { scope: 'window' })

  const constrainOffset = (offset: { dx: number; dy: number }): { dx: number; dy: number } => {
    const rect = containerRef.current?.getBoundingClientRect()

    if (!rect) {
      return offset
    }

    const maxX = Math.max(0, (window.innerWidth - rect.width) / 2 - 12)
    const maxY = Math.max(0, (window.innerHeight - rect.height) / 2 - 12)

    return {
      dx: Math.max(-maxX, Math.min(maxX, offset.dx)),
      dy: Math.max(-maxY, Math.min(maxY, offset.dy))
    }
  }

  useEffect(() => {
    const constrain = (): void => {
      setDialogOffset(previous => {
        const next = constrainOffset(previous)

        return next.dx === previous.dx && next.dy === previous.dy ? previous : next
      })
      probeInteractiveRegions()
    }

    const observer = new ResizeObserver(constrain)

    if (containerRef.current) {
      observer.observe(containerRef.current)
    }

    window.addEventListener('resize', constrain)

    return () => {
      observer.disconnect()
      window.removeEventListener('resize', constrain)
    }
  }, [])

  // 基准偏移只在松手时提交，内容尺寸改变时仍按真实卡片居中。
  const { delta: dialogDragDelta, onPointerDown: onRawDialogPointerDown } = usePointerDrag({
    threshold: DRAG_THRESHOLD,
    onCommit: ({ dx, dy }) => {
      setDialogOffset(previous => constrainOffset({ dx: previous.dx + dx, dy: previous.dy + dy }))
    }
  })

  useEffect(() => {
    probeInteractiveRegions()
  }, [dialogOffset, dialogDragDelta])

  // 只拖动步骤栏，正文滚动、文本选择和表单控件保留原生操作。
  const onDialogPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    const target = e.target as HTMLElement

    if (!target.closest('[data-onboarding-drag-handle]')) {
      return
    }

    onRawDialogPointerDown(e)
  }

  const dx = dialogOffset.dx + dialogDragDelta.dx
  const dy = dialogOffset.dy + dialogDragDelta.dy

  return (
    <div
      aria-label={dict.onboarding.progressAria}
      aria-modal="true"
      className={`${styles.dialog} ${SURFACE_OVERLAY}`}
      onPointerDown={onDialogPointerDown}
      ref={containerRef}
      role="dialog"
      style={{
        transform: `translate(-50%, -50%) translate(clamp(50% - 50vw + 12px, ${dx}px, 50vw - 50% - 12px), clamp(50% - 50vh + 12px, ${dy}px, 50vh - 50% - 12px))`
      }}
    >
      {children}
    </div>
  )
}

export function RegenFeedbackInput({
  disabled,
  id,
  initial = false
}: {
  disabled?: boolean
  id?: string
  initial?: boolean
}): React.JSX.Element {
  const t = useStrings().onboarding
  const value = useStore($regenFeedback)

  return (
    <textarea
      className={`${INPUT_CLASS} text-xs`}
      disabled={disabled}
      id={id}
      maxLength={MAX_IMAGE_DESCRIPTION}
      onChange={e => $regenFeedback.set(e.target.value)}
      placeholder={initial ? t.feedbackExample : t.feedbackExampleRefine}
      rows={2}
      value={value}
    />
  )
}

export function EditAvatarButton({
  busy,
  disabledByReference,
  onEdit
}: {
  busy: boolean
  disabledByReference: boolean
  onEdit: () => void
}): React.JSX.Element {
  const t = useStrings().onboarding
  const feedback = useStore($regenFeedback)
  const disabled = busy || disabledByReference || !feedback.trim()

  return (
    <button
      className="text-body transition hover:text-strong disabled:opacity-40"
      disabled={disabled}
      onClick={onEdit}
      title={disabledByReference ? t.refineDisabledByReference : t.refineHint}
      type="button"
    >
      {t.refineAction}
    </button>
  )
}
