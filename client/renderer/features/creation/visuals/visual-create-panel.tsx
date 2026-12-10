import { useStore } from '@nanostores/react'
import type React from 'react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import { $appNavigationRevision, openCreation } from '@/app/navigation/app-navigation'
import { MediaPreview } from '@/features/media'
import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { ArrowLeft, ImagePlus } from '@/shared/lib/icons'
import { failureText, ipcErrorCode, isUncertainMutationIpc } from '@/shared/lib/ipc-error'
import { cn } from '@/shared/lib/utils'
import { useStrings } from '@/shared/strings'
import {
  BTN_GHOST,
  BTN_PRIMARY,
  BTN_SUBTLE,
  CapsuleTabs,
  Disclosure,
  ErrorBanner,
  FIELD_LABEL,
  INPUT_CLASS
} from '@/ui'
import type { PageFocus } from '@ipc/contracts'
import type { VisualDetail, VisualInterpretation, VisualJob } from '@protocol'

import { composeDescribedInput } from '../../../../../shared/described-input'
import {
  isStaleDraftError,
  VISUAL_CREATION_INTENTS,
  VISUAL_DESCRIPTION_MAX_LENGTH,
  VISUAL_REFERENCE_MAX_MIB,
  visualReferenceAccept,
  visualReferenceKind,
  visualRefinementMaxLength
} from '../../../../../shared/visuals'

import { visualsApi } from './api'
import { $visualsUi, beginStudioInterpretation, captureStudioDraft, updateStudio } from './visuals-state'

type CreationFocus = Extract<PageFocus, { page: 'creation' }>

const VISUAL_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,video/mp4,video/webm,video/quicktime,.mov'

const ACCEPTED_MIME = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'video/mp4',
  'video/webm',
  'video/quicktime'
]

/** 文件校验：先按 MIME，再按扩展名兜底（MOV 部分系统不回报 MIME）。 */
function acceptedFile(file: File): boolean {
  return ACCEPTED_MIME.includes(file.type) || /\.(png|jpe?g|webp|gif|mp4|webm|mov)$/i.test(file.name)
}

/**
 * 创建影像专注视图：描述 → 预览 → 确认；上传是独立入口，拖放或选文件后提交。
 * 客户端不解析草稿字段，只展示服务端给出的摘要与细节。
 */
export function VisualCreatePanel({
  editor,
  returnTo,
  onCreated,
  onUploaded,
  onExit
}: {
  editor: NonNullable<CreationFocus['visualEditor']>
  returnTo: NonNullable<CreationFocus['visualReturnTo']>
  onCreated: (job: VisualJob) => void
  onUploaded: (detail: VisualDetail) => void
  onExit: () => void
}): React.JSX.Element {
  const strings = useStrings()
  const t = strings.studio
  const v = strings.visuals
  const { sections } = useStore($visualsUi)
  const section = editor === 'sprite' ? 'sprite' : 'complete'
  const studio = sections[section].studio
  const uploadMode = editor === 'upload'
  const reference = editor === 'create' ? studio.reference : null
  const videoMode = editor === 'create' && studio.intent === 'video'
  const heading = uploadMode ? v.composer.upload : section === 'sprite' ? v.composer.createSprite : v.composer.create

  const preview = studio.preview as VisualInterpretation | null
  const [busy, setBusy] = useState<'interpret' | 'create' | 'upload' | 'reference' | null>(null)
  const [referenceVideo, setReferenceVideo] = useState<boolean | null>(null)
  const [error, setError] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const pickedFile = useRef<File | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const referenceInput = useRef<HTMLInputElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const begin = useAsyncGuard()
  const acceptsVideo = videoMode && referenceVideo === true

  useLayoutEffect(() => {
    headingRef.current?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    if (!videoMode) {
      return
    }

    let current = true
    void visualsApi.creationOptions().then(
      result => {
        if (current) {
          setReferenceVideo(result.reference_video)
        }
      },
      () => {
        if (current) {
          setReferenceVideo(null)
        }
      }
    )

    return () => {
      current = false
    }
  }, [videoMode])

  const patch = (next: Partial<typeof studio>): void => {
    updateStudio(section, next)
    setError('')
  }

  const beginRequest = () => {
    const draft = captureStudioDraft(section, studio)

    if (!draft) {
      return null
    }

    const live = begin()
    const navigationRevision = $appNavigationRevision.get()
    const currentView = (): boolean => live() && draft.scope() && navigationRevision === $appNavigationRevision.get()

    return { currentDraft: draft.currentDraft, currentView, live }
  }

  const interpret = async (): Promise<void> => {
    const description = composeDescribedInput(studio.description, studio.refinement)

    if ((!description && !reference) || busy) {
      return
    }

    if (description.length > VISUAL_DESCRIPTION_MAX_LENGTH) {
      setError(t.descriptionLimit(VISUAL_DESCRIPTION_MAX_LENGTH))

      return
    }

    const request = beginRequest()

    if (!request) {
      return
    }

    // 结果只在请求代次与草稿修订都未变时落地：改描述、换类型或退出都会作废在途整理。
    const accept = beginStudioInterpretation(section)
    setBusy('interpret')
    setError('')

    try {
      const result = await visualsApi.interpret({ description, intent: studio.intent, reference_id: reference?.id })

      if (!request.currentView() || !accept()) {
        return
      }

      patch({ preview: result, description, refinement: '', submissionUncertain: false })
    } catch (failure) {
      // 过期失败不替换当前提示，也不清草稿。
      if (request.currentView() && accept()) {
        if (ipcErrorCode(failure) === 'reference_missing') {
          updateStudio(section, { reference: null, preview: null, description, refinement: '' })
        }

        setError(failureText(failure, t.interpretFailed))
      }
    } finally {
      if (request.live()) {
        setBusy(null)
      }
    }
  }

  const confirm = async (): Promise<void> => {
    if (!preview || !preview.draft || busy) {
      return
    }

    const request = beginRequest()

    if (!request) {
      return
    }

    setBusy('create')
    setError('')

    try {
      const job = await visualsApi.create(preview.draft as Record<string, unknown>)

      if (!request.currentDraft()) {
        return
      }

      const visible = request.currentView()
      updateStudio(section, {
        preview: null,
        description: '',
        refinement: '',
        reference: null,
        intent: VISUAL_CREATION_INTENTS[section][0],
        submissionUncertain: false
      })

      if (visible) {
        onCreated(job)
      }
    } catch (failure) {
      if (!request.currentDraft()) {
        return
      }

      const visible = request.currentView()

      const code = ipcErrorCode(failure)

      if (code === 'reference_missing') {
        updateStudio(section, { reference: null, preview: null, submissionUncertain: false })

        if (visible) {
          setError(failureText(failure, t.invalidated))
        }
      } else if (isStaleDraftError(code)) {
        updateStudio(section, { preview: null, submissionUncertain: false })

        if (visible) {
          setError(t.invalidated)
        }
      } else {
        const uncertain = isUncertainMutationIpc(failure)
        updateStudio(section, { submissionUncertain: uncertain })

        if (visible) {
          setError(uncertain ? t.submissionUncertain : failureText(failure, t.createFailed))
        }
      }
    } finally {
      if (request.live()) {
        setBusy(null)
      }
    }
  }

  const uploadReference = async (file: File): Promise<void> => {
    if (busy) {
      return
    }

    const mediaKind = visualReferenceKind(file, acceptsVideo)

    if (!mediaKind) {
      setError(v.composer.unsupportedFile)

      return
    }

    const maxMiB = VISUAL_REFERENCE_MAX_MIB[mediaKind]

    if (file.size === 0 || file.size > maxMiB * 1024 ** 2) {
      setError(t.referenceSize(maxMiB))

      return
    }

    const request = beginRequest()

    if (!request) {
      return
    }

    const current = () => request.currentView() && request.currentDraft()
    setBusy('reference')
    setError('')

    try {
      const data = new Uint8Array(await file.arrayBuffer())

      if (current()) {
        const uploaded = await visualsApi.uploadReference(data, mediaKind)

        if (current()) {
          patch({ reference: { ...uploaded, name: file.name } })
        }
      }
    } catch (failure) {
      if (current()) {
        setError(failureText(failure, t.referenceFailed))
      }
    } finally {
      if (request.live()) {
        setBusy(null)
      }
    }
  }

  const upload = async (): Promise<void> => {
    if (!file || busy) {
      return
    }

    const request = beginRequest()

    if (!request) {
      return
    }

    const current = (): boolean => request.currentView() && pickedFile.current === file
    setBusy('upload')
    setError('')

    try {
      const data = new Uint8Array(await file.arrayBuffer())

      if (!current()) {
        return
      }

      const result = await visualsApi.upload(data, { filename: file.name })

      if (!current()) {
        return
      }

      chooseFile(null)

      if (fileInput.current) {
        fileInput.current.value = ''
      }

      onUploaded(result)
    } catch (failure) {
      if (current()) {
        setError(failureText(failure, t.createFailed))
      }
    } finally {
      if (request.live()) {
        setBusy(null)
      }
    }
  }

  const chooseFile = (next: File | null): void => {
    pickedFile.current = next
    setFile(next)
  }

  const acceptFiles = (list: FileList | File[]): void => {
    if (busy) {
      return
    }

    const files = Array.from(list)

    if (files.length === 0) {
      return
    }

    if (files.length > 1) {
      setError(v.composer.multipleFiles)

      return
    }

    if (!acceptedFile(files[0])) {
      setError(v.composer.unsupportedFile)

      return
    }

    chooseFile(files[0])
    setError('')
  }

  const step = (): { label: string; section: 'actions' | 'wardrobe' | 'environment' } | null => {
    switch (preview?.next_step) {
      case 'create_action':
        return { label: t.stepAction, section: 'actions' }

      case 'create_outfit':
        return { label: t.stepOutfit, section: 'wardrobe' }

      case 'create_scene':
        return { label: t.stepScene, section: 'environment' }

      default:
        return null
    }
  }

  const next = step()
  const canStart = Boolean(preview?.draft && !studio.refinement.trim())
  const refinementMaxLength = visualRefinementMaxLength(studio.description)

  const referenceSummary = reference && (
    <div className="flex min-w-0 items-center gap-3">
      <MediaPreview key={reference.id} type={reference.media_kind} url={reference.preview_url}>
        {state => {
          if (state.failed) {
            return (
              <p className="text-xs text-muted" role="status">
                {t.referencePreviewFailed}
              </p>
            )
          }

          return state.status === 'ready' && state.src ? (
            reference.media_kind === 'video' ? (
              <video
                aria-label={reference.name}
                className="aspect-video w-36 shrink-0 rounded-lg bg-fill-faint"
                controls
                onError={state.onError}
                playsInline
                preload="metadata"
                src={state.src}
              />
            ) : (
              <img
                alt={reference.name}
                className="size-14 shrink-0 rounded-lg object-cover"
                onError={state.onError}
                src={state.src}
              />
            )
          ) : null
        }}
      </MediaPreview>
      <div className="min-w-0 text-xs">
        <p className="text-muted">{reference.media_kind === 'video' ? t.referenceVideo : t.referenceImage}</p>
        <p className="break-words text-strong">{reference.name}</p>
      </div>
    </div>
  )

  return (
    <div className="mx-auto max-w-xl space-y-5">
      <header className="space-y-3">
        <button className={BTN_SUBTLE} onClick={onExit} type="button">
          <ArrowLeft aria-hidden="true" className="size-3.5" />
          <span>{returnTo === 'home' ? strings.creationHome.back : v.backToList}</span>
        </button>
        <h1 className="text-xl font-semibold text-strong focus:outline-none" ref={headingRef} tabIndex={-1}>
          {heading}
        </h1>
      </header>

      {(error || (!uploadMode && studio.submissionUncertain)) && (
        <ErrorBanner message={error || t.submissionUncertain} />
      )}

      {!uploadMode ? (
        <>
          {!preview && (
            <>
              {section === 'complete' && (
                <CapsuleTabs
                  ariaLabel={t.intentLabel}
                  disabled={busy === 'reference'}
                  onChange={value =>
                    patch({
                      intent: value,
                      reference: value === 'photo' && reference?.media_kind === 'video' ? null : reference
                    })
                  }
                  options={VISUAL_CREATION_INTENTS.complete.map(value => ({
                    value,
                    label: t.intents[value]
                  }))}
                  size="sm"
                  value={studio.intent === 'motion' ? VISUAL_CREATION_INTENTS.complete[0] : studio.intent}
                  variant="segmented"
                />
              )}
              <p className="text-[11px] leading-relaxed text-muted">{t.intents[`${studio.intent}Hint`]}</p>
              <label className="block">
                <span className={FIELD_LABEL}>
                  {editor === 'create' ? t.optionalDescriptionLabel : t.descriptionLabel}
                </span>
                <textarea
                  className={cn(INPUT_CLASS, 'min-h-24')}
                  disabled={busy === 'reference'}
                  maxLength={VISUAL_DESCRIPTION_MAX_LENGTH}
                  onChange={event => patch({ description: event.currentTarget.value })}
                  placeholder={section === 'sprite' ? v.composer.spritePlaceholder : t.descriptionPlaceholder}
                  value={studio.description}
                />
              </label>
              {editor === 'create' && (
                <div className="space-y-2 rounded-xl border border-line-hairline bg-fill-faint/40 p-3">
                  {referenceSummary}
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      className={BTN_SUBTLE}
                      disabled={busy !== null}
                      onClick={() => referenceInput.current?.click()}
                      type="button"
                    >
                      <ImagePlus aria-hidden="true" className="size-4" />
                      {reference ? t.replaceReference : acceptsVideo ? t.addMediaReference : t.addImageReference}
                    </button>
                    {reference && (
                      <button
                        className={BTN_GHOST}
                        disabled={busy !== null}
                        onClick={() => patch({ reference: null })}
                        type="button"
                      >
                        {t.removeReference}
                      </button>
                    )}
                    {busy === 'reference' && (
                      <span className="text-xs text-muted" role="status">
                        {t.referenceUploading}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-muted">
                    {acceptsVideo
                      ? t.videoReferenceHint
                      : videoMode && referenceVideo === false
                        ? t.imageOnlyReferenceHint
                        : t.referenceHint}
                  </p>
                  <input
                    accept={visualReferenceAccept(acceptsVideo)}
                    hidden
                    onChange={event => {
                      const picked = event.currentTarget.files?.[0]
                      event.currentTarget.value = ''

                      if (picked) {
                        void uploadReference(picked)
                      }
                    }}
                    ref={referenceInput}
                    type="file"
                  />
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                <button
                  className={BTN_PRIMARY}
                  disabled={busy !== null || (!studio.description.trim() && !reference)}
                  onClick={() => void interpret()}
                  type="button"
                >
                  {busy === 'interpret' ? t.describing : t.previewPlan}
                </button>
              </div>
              {section === 'complete' ? (
                <Disclosure chevron title={t.otherUses} variant="inline">
                  <button
                    className={BTN_SUBTLE}
                    onClick={() => void openCreation('visuals', { visualEditor: 'sprite', visualReturnTo: returnTo })}
                    type="button"
                  >
                    {v.sections.sprite}
                  </button>
                  <p className="mt-1 text-xs text-muted">{t.spriteUse}</p>
                </Disclosure>
              ) : (
                <button
                  className={BTN_GHOST}
                  onClick={() => void openCreation('visuals', { visualEditor: 'create', visualReturnTo: returnTo })}
                  type="button"
                >
                  {v.composer.create}
                </button>
              )}
            </>
          )}

          {preview && (
            <div className="space-y-3 rounded-xl border border-line-hairline bg-fill-faint/40 p-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted">
                  {preview.feasible ? t.previewTitle : t.infeasible}
                </span>
                <button
                  className={BTN_GHOST}
                  disabled={busy !== null}
                  onClick={() =>
                    patch({
                      preview: null,
                      description: composeDescribedInput(studio.description, studio.refinement),
                      refinement: '',
                      submissionUncertain: false
                    })
                  }
                  type="button"
                >
                  {editor === 'create' ? t.editInputs : t.editDescription}
                </button>
              </div>
              {preview.feasible ? (
                <>
                  <p className="text-sm font-semibold text-strong">{preview.summary}</p>
                  <dl className="grid gap-1 text-xs text-muted">
                    {preview.details.map(item => (
                      <div className="flex gap-2" key={`${item.label}:${item.value}`}>
                        <dt className="shrink-0 text-faint">{item.label}</dt>
                        <dd className="min-w-0 break-words">{item.value}</dd>
                      </div>
                    ))}
                  </dl>
                  {preview.materials.some(material => material.preview_url) && (
                    <div className="flex gap-2">
                      {preview.materials
                        .filter(material => material.preview_url)
                        .map(material => (
                          <MediaPreview key={material.id} type="image" url={material.preview_url ?? ''}>
                            {state =>
                              state.status === 'ready' && state.src ? (
                                <img
                                  alt={material.name}
                                  className="size-16 rounded-lg border border-line-hairline object-cover"
                                  onError={state.onError}
                                  src={state.src}
                                />
                              ) : (
                                <span className="size-16 rounded-lg border border-line-hairline bg-fill-faint" />
                              )
                            }
                          </MediaPreview>
                        ))}
                    </div>
                  )}
                </>
              ) : (
                <div className="space-y-2">
                  <p className="text-xs text-muted">{preview.reason}</p>
                  {next && (
                    <button
                      className={BTN_SUBTLE}
                      onClick={() =>
                        void openCreation(next.section, { visualEditor: editor, visualReturnTo: returnTo })
                      }
                      type="button"
                    >
                      {next.label}
                    </button>
                  )}
                </div>
              )}
              {referenceSummary}
              <label className="block">
                <span className={FIELD_LABEL}>{t.refineLabel}</span>
                <input
                  className={INPUT_CLASS}
                  disabled={busy === 'create' || (refinementMaxLength === 0 && !studio.refinement)}
                  maxLength={refinementMaxLength}
                  onChange={event => patch({ refinement: event.currentTarget.value })}
                  placeholder={refinementMaxLength ? t.refinePlaceholder : t.refineFull}
                  value={studio.refinement}
                />
              </label>
              <div className="flex flex-wrap gap-2">
                {preview.feasible && (
                  <button
                    className={canStart ? BTN_PRIMARY : BTN_SUBTLE}
                    disabled={busy !== null || !canStart}
                    onClick={() => void confirm()}
                    type="button"
                  >
                    {busy === 'create'
                      ? v.composer.creating
                      : studio.submissionUncertain
                        ? t.checkSubmission
                        : t.confirm}
                  </button>
                )}
                <button
                  className={canStart ? BTN_SUBTLE : BTN_PRIMARY}
                  disabled={busy !== null}
                  onClick={() => void interpret()}
                  type="button"
                >
                  {busy === 'interpret' ? t.describing : t.refine}
                </button>
              </div>
            </div>
          )}
        </>
      ) : (
        <>
          <p className="text-[11px] leading-relaxed text-muted">{v.composer.uploadHint}</p>
          <div
            className={cn(
              'grid place-items-center gap-2 rounded-xl border-2 border-dashed px-4 py-8 text-center transition',
              dragOver ? 'border-accent bg-accent-soft/20' : 'border-line-standard bg-fill-faint/40'
            )}
            onDragLeave={() => setDragOver(false)}
            onDragOver={event => {
              event.preventDefault()
              setDragOver(true)
            }}
            onDrop={event => {
              event.preventDefault()
              setDragOver(false)
              acceptFiles(event.dataTransfer.files)
            }}
          >
            <ImagePlus aria-hidden="true" className="size-6 text-faint" />
            <p className="text-xs font-medium text-strong">
              {dragOver ? v.composer.dropzoneActive : v.composer.dropzoneTitle}
            </p>
            <p className="text-[11px] text-muted">{v.composer.dropzoneHint}</p>
            <button
              className={BTN_SUBTLE}
              disabled={busy !== null}
              onClick={() => fileInput.current?.click()}
              type="button"
            >
              {v.composer.browse}
            </button>
            <p className="text-[10px] text-faint">{v.composer.supportedFormats}</p>
            <input
              accept={VISUAL_ACCEPT}
              className="hidden"
              onChange={event => acceptFiles(event.currentTarget.files ?? [])}
              ref={fileInput}
              type="file"
            />
          </div>

          {file && (
            <div className="space-y-2 rounded-xl border border-line-hairline bg-fill-faint/40 p-3">
              <p className="break-all text-xs font-medium text-strong">{file.name}</p>
              <p className="text-[11px] leading-relaxed text-muted">{v.composer.fileReady}</p>
              <div className="flex flex-wrap gap-2">
                <button className={BTN_PRIMARY} disabled={busy !== null} onClick={() => void upload()} type="button">
                  {busy === 'upload' ? v.composer.uploading : v.composer.uploadSubmit}
                </button>
                <button
                  className={BTN_SUBTLE}
                  disabled={busy !== null}
                  onClick={() => fileInput.current?.click()}
                  type="button"
                >
                  {v.composer.replaceFile}
                </button>
                <button
                  className={BTN_GHOST}
                  disabled={busy !== null}
                  onClick={() => {
                    chooseFile(null)

                    if (fileInput.current) {
                      fileInput.current.value = ''
                    }
                  }}
                  type="button"
                >
                  {v.composer.removeFile}
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}
