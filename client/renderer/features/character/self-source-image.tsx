import { type ClipboardEvent, type DragEvent, type ReactElement, useEffect, useRef, useState } from 'react'

import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { useClipboard } from '@/shared/hooks/use-clipboard'
import { useLatestRef } from '@/shared/hooks/use-latest-ref'
import { Copy, Download, FileImage } from '@/shared/lib/icons'
import { failureText, isUncertainMutationIpc } from '@/shared/lib/ipc-error'
import { registerStorageClearHandler } from '@/shared/lib/storage'
import { trimOldest } from '@/shared/lib/trim-oldest'
import { fileApi } from '@/shared/platform/desktop'
import { getStrings, useStrings } from '@/shared/strings'
import { BTN_PRIMARY, BTN_SUBTLE, HINT_TEXT } from '@/ui'
import { ImageLightboxButton } from '@/ui/image-lightbox-button'

import type { ApiSchemas } from '../../../../shared/api.generated'

import { pickAvatarImage, type PickedImage, readPickedImageFile, resolvePortraitUrl } from './avatar-image'

interface FinishedImageOptions {
  adopt: (image: PickedImage, targetId?: string) => Promise<void>
  confirmLabel: string
  disabled?: boolean
  hint?: string
  recover?: () => Promise<boolean>
  targetId?: string
}

export function useFinishedImage({
  adopt,
  confirmLabel,
  disabled = false,
  hint,
  recover,
  targetId
}: FinishedImageOptions) {
  const dict = useStrings()
  const t = dict.selfSource
  const begin = useAsyncGuard()
  const [selection, setSelection] = useState<{ image: PickedImage; targetId?: string } | null>(null)
  const image = selection?.image ?? null
  const targetChanged = selection !== null && selection.targetId !== targetId
  const [error, setError] = useState<string | null>(null)
  const [working, setWorking] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [recovery, setRecovery] = useState<'unknown' | 'inspected' | null>(null)
  const active = useRef(false)
  const confirm = useRef<HTMLButtonElement>(null)
  const entry = useRef<HTMLButtonElement>(null)
  const origin = useRef<HTMLButtonElement | null>(null)
  const [previewReady, setPreviewReady] = useState(false)

  const pick = async (read: () => ReturnType<typeof pickAvatarImage>, trigger?: HTMLButtonElement): Promise<void> => {
    if (disabled || recovery || active.current) {
      return
    }

    if (trigger && !image) {
      origin.current = trigger
    }

    active.current = true
    setWorking(true)
    setError(null)
    const live = begin()

    try {
      const result = await read()

      if (!live() || !result) {
        return
      }

      if ('error' in result) {
        setError(result.error)
      } else {
        if (image?.previewUrl !== result.image.previewUrl) {
          setPreviewReady(false)
        }

        setSelection({ image: result.image, targetId })
      }
    } finally {
      if (live()) {
        active.current = false
        setWorking(false)
      }
    }
  }

  useEffect(() => {
    if (image && previewReady) {
      confirm.current?.focus({ preventScroll: true })
    }
  }, [image, previewReady])

  const clear = (): void => {
    setSelection(null)
    setError(null)
    setRecovery(null)
    requestAnimationFrame(() => {
      const target = origin.current?.isConnected ? origin.current : entry.current
      target?.focus({ preventScroll: true })
    })
  }

  const commit = async (): Promise<void> => {
    if (!selection || targetChanged || !previewReady || disabled || recovery || active.current) {
      return
    }

    const live = begin()
    active.current = true
    setWorking(true)
    setSubmitting(true)
    setError(null)

    try {
      await adopt(selection.image, selection.targetId)

      if (live()) {
        clear()
      }
    } catch (cause) {
      if (live()) {
        if (recover && isUncertainMutationIpc(cause)) {
          setRecovery('unknown')
          setError(failureText(cause, dict.creation.unknown))
        } else {
          setError(failureText(cause, t.adoptFailed))
        }
      }
    } finally {
      if (live()) {
        active.current = false
        setWorking(false)
        setSubmitting(false)
      }
    }
  }

  const checkResult = async (): Promise<void> => {
    if (!recover || active.current) {
      return
    }

    const live = begin()
    active.current = true
    setWorking(true)
    setError(null)

    try {
      const found = await recover()

      if (live()) {
        if (found) {
          clear()
        } else {
          setRecovery('inspected')
          setError(dict.creation.inspectionHint)
        }
      }
    } catch (cause) {
      if (live()) {
        setError(failureText(cause, dict.creation.previewFailed))
      }
    } finally {
      if (live()) {
        active.current = false
        setWorking(false)
      }
    }
  }

  const acceptFiles = (files: FileList | null): boolean => {
    const file = Array.from(files ?? []).find(candidate => candidate.type.startsWith('image/'))

    if (!file || disabled || recovery || active.current) {
      return false
    }

    void pick(() => readPickedImageFile(file))

    return true
  }

  return {
    selected: image !== null,
    targetChanged,
    working,
    pickerHint: !image && !disabled && <p className={HINT_TEXT}>{t.dropOrPaste}</p>,
    error: error && (
      <p className="text-xs text-danger-fg" role="alert">
        {error}
      </p>
    ),
    dropTarget: {
      onDragOver: (event: DragEvent) => {
        if (event.dataTransfer.types.includes('Files')) {
          event.preventDefault()
        }
      },
      onDrop: (event: DragEvent) => {
        if (event.dataTransfer.files.length) {
          event.preventDefault()
          acceptFiles(event.dataTransfer.files)
        }
      },
      onPaste: (event: ClipboardEvent) => {
        if (acceptFiles(event.clipboardData.files)) {
          event.preventDefault()
        }
      }
    },
    pickButton: (label = t.open, primary = false): ReactElement => (
      <button
        className={primary ? BTN_PRIMARY : BTN_SUBTLE}
        disabled={disabled || working}
        onClick={event => void pick(() => pickAvatarImage(t.pickTitle), event.currentTarget)}
        ref={label === t.open || primary ? entry : undefined}
        title={t.dropOrPaste}
        type="button"
      >
        <FileImage className="size-3.5" />
        {label}
      </button>
    ),
    preview: image && (
      <section aria-label={t.previewTitle} className="space-y-3">
        <h3 className="text-sm font-semibold text-strong">{t.previewTitle}</h3>
        <ImageLightboxButton
          className="block w-full cursor-zoom-in overflow-hidden rounded-xl border border-line-hairline bg-fill-trough"
          name={t.previewTitle}
          url={image.previewUrl}
        >
          <img
            alt={t.previewTitle}
            className="mx-auto block max-h-[47vh] w-full object-contain"
            key={image.previewUrl}
            onError={() => {
              setPreviewReady(false)
              setError(dict.common.imagePick.readFailed)
            }}
            onLoad={() => setPreviewReady(true)}
            src={image.previewUrl}
          />
        </ImageLightboxButton>
        {hint && <p className={HINT_TEXT}>{hint}</p>}
      </section>
    ),
    actions:
      image &&
      (recovery ? (
        <button
          className={BTN_PRIMARY}
          disabled={working}
          onClick={() => {
            if (recovery === 'inspected') {
              setRecovery(null)
              setError(null)
            } else {
              void checkResult()
            }
          }}
          type="button"
        >
          {working
            ? dict.common.loading
            : recovery === 'inspected'
              ? dict.creation.finishWaiting
              : dict.creation.checkResult}
        </button>
      ) : (
        <>
          <button className={BTN_SUBTLE} disabled={working} onClick={clear} type="button">
            {t.cancelSelection}
          </button>
          <button
            className={BTN_SUBTLE}
            disabled={disabled || working}
            onClick={() => void pick(() => pickAvatarImage(t.pickTitle))}
            type="button"
          >
            {t.replaceImage}
          </button>
          <button
            className={BTN_PRIMARY}
            disabled={disabled || targetChanged || working || !previewReady}
            onClick={() => void commit()}
            ref={confirm}
            type="button"
          >
            {submitting ? t.adopting : confirmLabel}
          </button>
        </>
      ))
  }
}

export interface DrawingInstructions {
  prompt: string
  references: { label: string; url: string }[]
}

export function appearanceDrawingInstructions(
  response: ApiSchemas['ImagePromptResponse'],
  image?: PickedImage | null
): DrawingInstructions {
  const t = getStrings().selfSource
  const labels = { appearance: t.refAppearance, avatar: t.refs.avatarSeed, fullbody: t.refs.fullbodySeed }

  return {
    prompt: response.prompt,
    references: response.references.flatMap(({ role, url }) => {
      const src = url ?? (role === 'appearance' ? image?.previewUrl : undefined)

      return src ? [{ label: labels[role], url: src }] : []
    })
  }
}

interface PreparedInstructions {
  instructions: DrawingInstructions
  description: string | undefined
  referenceUrl: string | undefined
  cacheKey: string | undefined
}

const preparedGuides = new Map<string, PreparedInstructions>()
registerStorageClearHandler(() => preparedGuides.clear())

interface ExternalImageGuidanceProps {
  busy?: boolean
  blockedReason?: string
  fetchInstructions?: () => Promise<DrawingInstructions>
  instructions?: DrawingInstructions
  onPreparing?: (busy: boolean) => void
  uploadAction?: ReactElement
  initiallyOpen?: boolean
  description?: string
  reference?: PickedImage | null
  cacheKey?: string
}

export function ExternalImageGuidance({
  busy = false,
  blockedReason,
  fetchInstructions,
  instructions,
  onPreparing,
  uploadAction,
  initiallyOpen = false,
  description,
  reference,
  cacheKey
}: ExternalImageGuidanceProps): ReactElement {
  const t = useStrings().selfSource
  const begin = useAsyncGuard()
  const { copy, status } = useClipboard()
  const latestDescription = useLatestRef(description)
  const referenceUrl = reference?.previewUrl
  const latestReference = useLatestRef(referenceUrl)
  const latestCacheKey = useLatestRef(cacheKey)

  const [prepared, setPrepared] = useState<PreparedInstructions | undefined>(() =>
    cacheKey ? preparedGuides.get(cacheKey) : undefined
  )

  const [preparing, setPreparing] = useState(false)
  const [prepareError, setPrepareError] = useState<string | null>(null)
  const [showPrompt, setShowPrompt] = useState(false)
  const [copyError, setCopyError] = useState(false)
  const running = useRef(false)

  const matchingDraft =
    prepared?.cacheKey === cacheKey && prepared?.description === description && prepared?.referenceUrl === referenceUrl

  const result = instructions ?? (matchingDraft ? prepared?.instructions : undefined)

  const copyInstructions = async (): Promise<void> => {
    if (running.current || busy || blockedReason) {
      return
    }

    running.current = true
    setCopyError(false)
    setPrepareError(null)
    const live = begin()
    let ready = result

    const sameDraft = (): boolean =>
      cacheKey === latestCacheKey.current &&
      description === latestDescription.current &&
      referenceUrl === latestReference.current

    try {
      if (!ready && fetchInstructions) {
        setPreparing(true)
        onPreparing?.(true)

        try {
          ready = await fetchInstructions()
        } catch (cause) {
          if (live()) {
            setPrepareError(failureText(cause, t.prepareFailed))
          }

          return
        }

        if (!live() || !sameDraft()) {
          return
        }

        const entry = { instructions: ready, description, referenceUrl, cacheKey }
        setPrepared(entry)

        if (cacheKey) {
          preparedGuides.set(cacheKey, entry)
          trimOldest(preparedGuides, 12)
        }
      }

      if (ready) {
        try {
          await copy(ready.prompt)
        } catch {
          if (live()) {
            setShowPrompt(true)
            setCopyError(true)
          }
        }
      }
    } finally {
      if (live()) {
        running.current = false
        setPreparing(false)
        onPreparing?.(false)
      }
    }
  }

  return (
    <details
      className="rounded-xl border border-line-hairline bg-surface-card px-4 py-3"
      open={initiallyOpen || undefined}
    >
      <summary className="cursor-pointer text-sm font-medium text-body">{t.guidanceAction}</summary>
      <div className="mt-3 space-y-3">
        <p className={HINT_TEXT}>{t.guidanceHint}</p>
        <div className="flex flex-wrap items-center gap-2">
          <button
            className={BTN_SUBTLE}
            disabled={busy || preparing || Boolean(blockedReason) || (!result && !fetchInstructions)}
            onClick={() => void copyInstructions()}
            type="button"
          >
            <Copy className="size-3.5" />
            {preparing ? t.promptLoading : instructions ? t.copyAgain : t.preparePrompt}
          </button>
          {status === 'copied' && (
            <span className="text-xs text-body" role="status">
              {t.copied}
            </span>
          )}
        </div>
        {blockedReason && <p className={HINT_TEXT}>{blockedReason}</p>}
        {prepareError && (
          <p className="text-xs text-danger-fg" role="alert">
            {prepareError}
          </p>
        )}
        {copyError && (
          <p className="text-xs text-danger-fg" role="alert">
            {t.copyPromptManual}
          </p>
        )}
        {result && (
          <>
            {result.references.length > 0 && (
              <div className="grid gap-2 sm:grid-cols-2">
                {result.references.map(reference => (
                  <DrawingReference key={reference.label + reference.url.split('?')[0]} {...reference} />
                ))}
              </div>
            )}
            <details onToggle={event => setShowPrompt(event.currentTarget.open)} open={showPrompt}>
              <summary className="cursor-pointer text-xs text-body">{t.fullPrompt}</summary>
              <p className="mt-2 max-h-48 overflow-y-auto rounded-lg bg-fill-trough p-3 text-xs leading-relaxed whitespace-pre-wrap break-words select-text">
                {result.prompt}
              </p>
            </details>
          </>
        )}
        {uploadAction}
      </div>
    </details>
  )
}

function DrawingReference({ label, url }: DrawingInstructions['references'][number]): ReactElement {
  const t = useStrings().selfSource
  const begin = useAsyncGuard()
  const [src, setSrc] = useState(url.startsWith('data:image/') ? url : '')
  const [loadError, setLoadError] = useState(false)
  const [saveState, setSaveState] = useState<'idle' | 'working' | 'saved' | 'failed'>('idle')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (url.startsWith('data:image/')) {
      return
    }

    let current = true
    const live = begin()
    void resolvePortraitUrl(url, { preferCache: attempt === 0 }).then(value => {
      if (current && live()) {
        setSrc(value ?? '')
        setLoadError(!value)
      }
    })

    return () => {
      current = false
    }
  }, [attempt, begin, url])

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-3 rounded-lg border border-line-hairline bg-fill-trough p-2.5">
      {src && (
        <ImageLightboxButton className="block shrink-0 cursor-zoom-in" name={label} url={src}>
          <img alt={label} className="size-12 rounded-md object-contain" onError={() => setLoadError(true)} src={src} />
        </ImageLightboxButton>
      )}
      <div className="min-w-0 space-y-1">
        <p className="text-xs font-medium text-strong">{label}</p>
        {loadError ? (
          <>
            <p className="text-xs text-danger-fg" role="alert">
              {t.referenceReadError}
            </p>
            <button className={BTN_SUBTLE} onClick={() => setAttempt(value => value + 1)} type="button">
              {t.retryReference}
            </button>
          </>
        ) : (
          <button
            className={BTN_SUBTLE}
            disabled={!src || saveState === 'working'}
            onClick={async () => {
              const live = begin()
              setSaveState('working')

              try {
                const saved = await fileApi().saveImage({ url: src })

                if (live()) {
                  setSaveState(saved ? 'saved' : 'idle')
                }
              } catch {
                if (live()) {
                  setSaveState('failed')
                }
              }
            }}
            type="button"
          >
            <Download className="size-3.5" />
            {t.saveDrawingReference}
          </button>
        )}
        {saveState === 'saved' && (
          <p className={HINT_TEXT} role="status">
            {t.savedReference}
          </p>
        )}
        {saveState === 'failed' && (
          <p className="text-xs text-danger-fg" role="alert">
            {t.referenceSaveError}
          </p>
        )}
      </div>
    </div>
  )
}
