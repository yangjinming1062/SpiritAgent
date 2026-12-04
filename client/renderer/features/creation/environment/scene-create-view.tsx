import { useStore } from '@nanostores/react'
import type React from 'react'
import { useLayoutEffect, useRef, useState } from 'react'

import {
  type DrawingInstructions,
  ExternalImageGuidance,
  pickAvatarImage,
  type PickedImage,
  useFinishedImage
} from '@/features/character'
import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { ArrowLeft, Sparkles } from '@/shared/lib/icons'
import { failureText } from '@/shared/lib/ipc-error'
import { cn } from '@/shared/lib/utils'
import { useStrings } from '@/shared/strings'
import {
  BTN_PRIMARY,
  BTN_SUBTLE,
  BusyButton,
  CreationActionBar,
  CreationFeedback,
  CreationWorkspace,
  Disclosure,
  HINT_TEXT,
  INPUT_CLASS,
  SettingCard
} from '@/ui'
import { ReferenceImageField } from '@/ui/reference-image-field'

import { $pausedScene, $pendingScene, $sceneCreationIssue, $sceneRegenerating, $sceneTaskSlow } from './scene'
import { sceneTaskFeedback } from './scene/task-feedback'

export interface SceneCreateDraft {
  notes: string
  reference: PickedImage | null
}

interface SceneCreateViewProps {
  busy: boolean
  draft: SceneCreateDraft
  onAdopt: (image: PickedImage, sceneId?: string) => Promise<void>
  onBack: () => void
  onChange: (next: Partial<SceneCreateDraft>) => void
  onCheckStatus: () => Promise<void>
  onCancelTask: (sceneId: string) => Promise<void>
  onCreate: () => void
  onFetchPrompt: () => Promise<DrawingInstructions>
}

export function SceneCreateView({
  busy,
  draft,
  onAdopt,
  onBack,
  onChange,
  onCheckStatus,
  onCancelTask,
  onCreate,
  onFetchPrompt
}: SceneCreateViewProps): React.JSX.Element {
  const pending = useStore($pendingScene)
  const regenerating = useStore($sceneRegenerating)
  const paused = useStore($pausedScene)
  const creationIssue = useStore($sceneCreationIssue)
  const slow = useStore($sceneTaskSlow)
  const strings = useStrings()
  const t = strings.living.scene
  const tToasts = strings.living.toasts
  const [preparingGuide, setPreparingGuide] = useState(false)
  const [selecting, setSelecting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [referenceError, setReferenceError] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [cancelled, setCancelled] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const begin = useAsyncGuard()
  const task = pending ?? regenerating ?? paused
  const taskFeedback = sceneTaskFeedback(task, strings, slow)
  const waitingUpload = pending?.stage === 'waiting_upload'
  const generating = Boolean((pending && !waitingUpload) || regenerating)
  const blocked = generating || (!waitingUpload && busy) || selecting || saving || creationIssue?.outcome === 'unknown'

  const finished = useFinishedImage({
    adopt: onAdopt,
    confirmLabel: strings.selfSource.uploadEnvironment,
    disabled: blocked || preparingGuide,
    hint: strings.selfSource.envUploadHint,
    targetId: waitingUpload ? pending.id : undefined
  })

  const formBusy = blocked || waitingUpload || finished.working || preparingGuide

  useLayoutEffect(() => {
    heading.current?.focus({ preventScroll: true })
  }, [])

  const chooseReference = async (): Promise<void> => {
    if (formBusy) {
      return
    }

    const isLive = begin()
    setSelecting(true)
    setReferenceError(false)
    const result = await pickAvatarImage(t.chooseReference)

    if (!isLive()) {
      return
    }

    if (result && 'image' in result) {
      onChange({ reference: result.image })
    } else if (result && 'error' in result) {
      setReferenceError(true)
    }

    setSelecting(false)
  }

  const runSaving = async (action: () => Promise<void>): Promise<void> => {
    const isLive = begin()
    setSaving(true)
    setActionError(null)

    try {
      await action()
    } catch (error) {
      if (isLive()) {
        setActionError(failureText(error, tToasts.sceneRegenerateFailed))
      }
    } finally {
      if (isLive()) {
        setSaving(false)
      }
    }
  }

  const cancelWaitingTask = async (): Promise<void> => {
    if (!task || saving || selecting) {
      return
    }

    const isLive = begin()
    await runSaving(async () => {
      await onCancelTask(task.id)

      if (isLive()) {
        setCancelled(true)
      }
    })
  }

  const feedback = (
    <>
      {creationIssue ? (
        <CreationFeedback
          actions={
            creationIssue.outcome === 'unknown' ? (
              <button
                className={BTN_SUBTLE}
                disabled={saving}
                onClick={() => void runSaving(onCheckStatus)}
                type="button"
              >
                {saving ? strings.common.loading : t.inspectLibrary}
              </button>
            ) : undefined
          }
          description={
            creationIssue.outcome === 'unknown'
              ? actionError || `${t.submissionUnknown} ${creationIssue.message}`
              : creationIssue.message
          }
          state={creationIssue.outcome === 'unknown' ? 'unknown' : 'error'}
          title={creationIssue.outcome === 'unknown' ? strings.creation.unknown : t.statuses.failed}
        />
      ) : (!waitingUpload && (taskFeedback || busy)) || saving || actionError || cancelled ? (
        <CreationFeedback
          description={
            actionError || taskFeedback?.description || (cancelled ? t.savedHint : strings.creation.inputLocked)
          }
          state={actionError ? 'error' : (taskFeedback?.state ?? (busy || saving ? 'working' : 'cancelled'))}
          title={
            actionError
              ? tToasts.sceneRegenerateFailed
              : (taskFeedback?.title ??
                (saving ? strings.common.saving : busy ? strings.common.loading : strings.creation.cancelled))
          }
        />
      ) : null}
    </>
  )

  const header = (
    <div className="flex items-center gap-3">
      <button className={cn(BTN_SUBTLE, 'shrink-0')} onClick={onBack} type="button">
        <ArrowLeft className="size-3.5" />
        <span>{t.backToLibrary}</span>
      </button>
      <div className="min-w-0 flex-1">
        <h2 className="truncate text-sm font-semibold text-strong" ref={heading} tabIndex={-1}>
          {waitingUpload ? strings.selfSource.envWaiting : t.newSceneTitle}
        </h2>
        {waitingUpload && pending.requirements && <p className="truncate text-xs text-muted">{pending.requirements}</p>}
      </div>
    </div>
  )

  const footer = (
    <div className="space-y-2">
      {feedback}
      {finished.error}
      {finished.targetChanged && !finished.working && creationIssue?.outcome !== 'unknown' && (
        <p className={HINT_TEXT} role="status">
          {t.uploadTargetChanged}
        </p>
      )}
      <CreationActionBar description={task ? undefined : t.savedHint}>
        {finished.selected ? (
          finished.actions
        ) : waitingUpload ? (
          <>
            {finished.pickButton(strings.selfSource.waitingPicker, true)}
            <button
              className={BTN_SUBTLE}
              disabled={blocked || finished.working || preparingGuide}
              onClick={() => void cancelWaitingTask()}
              type="button"
            >
              {t.cancelTask}
            </button>
          </>
        ) : task && generating ? (
          <button
            className={BTN_SUBTLE}
            disabled={selecting || saving}
            onClick={() => void cancelWaitingTask()}
            type="button"
          >
            {t.cancelTask}
          </button>
        ) : (
          <>
            <BusyButton
              busy={saving || generating}
              className={BTN_PRIMARY}
              disabled={formBusy || (!draft.notes.trim() && !draft.reference)}
              icon={<Sparkles className="size-3.5" />}
              onClick={() => {
                setCancelled(false)
                setActionError(null)
                onCreate()
              }}
            >
              <span>{generating ? t.generatingButton : strings.selfSource.generateEnvironment}</span>
            </BusyButton>
            {finished.pickButton()}
          </>
        )}
      </CreationActionBar>
    </div>
  )

  return (
    <>
      <CreationWorkspace
        className="mx-auto w-full max-w-4xl"
        footer={footer}
        header={header}
        imageDropTarget={finished.dropTarget}
      >
        <div className="space-y-4">
          {finished.selected ? (
            finished.preview
          ) : (
            <>
              {!waitingUpload && (
                <>
                  <p className="text-sm leading-relaxed text-muted">{t.intro}</p>
                  <SettingCard>
                    <div className="space-y-4 p-4">
                      <div className="space-y-2">
                        <label className="block space-y-1.5 text-xs text-body">
                          <span>{t.notesLabel}</span>
                          <textarea
                            aria-label={t.notesLabel}
                            className={INPUT_CLASS}
                            disabled={formBusy}
                            maxLength={500}
                            onChange={event => onChange({ notes: event.target.value })}
                            placeholder={t.notesPlaceholder}
                            rows={4}
                            value={draft.notes}
                          />
                        </label>
                      </div>
                      <Disclosure
                        bodyClassName="space-y-2"
                        className="space-y-2 border-t border-line-hairline pt-3"
                        open={draft.reference ? true : undefined}
                        summaryClassName="text-xs text-body"
                        title={t.referenceLabel}
                        variant="inline"
                      >
                        <p className={HINT_TEXT}>{t.referenceHint}</p>
                        <ReferenceImageField
                          alt={t.referenceLabel}
                          busy={formBusy}
                          error={referenceError ? t.referenceError : null}
                          imageUrl={draft.reference?.previewUrl ?? null}
                          onPick={() => void chooseReference()}
                          onRemove={() => onChange({ reference: null })}
                          pickLabel={t.chooseReference}
                          removeLabel={t.removeReference}
                          replaceLabel={t.replaceReference}
                          thumbClassName="relative h-20 w-28 overflow-hidden rounded-lg border border-line-hairline"
                        />
                      </Disclosure>
                    </div>
                  </SettingCard>
                </>
              )}
              {finished.pickerHint}
              {!generating && (
                <ExternalImageGuidance
                  busy={blocked || finished.working}
                  description={draft.notes}
                  fetchInstructions={waitingUpload ? undefined : onFetchPrompt}
                  initiallyOpen={waitingUpload}
                  instructions={
                    waitingUpload
                      ? {
                          prompt: pending.prompt,
                          references: pending.reference_url
                            ? [{ label: t.referenceLabel, url: pending.reference_url }]
                            : []
                        }
                      : undefined
                  }
                  onPreparing={setPreparingGuide}
                  reference={draft.reference}
                  uploadAction={waitingUpload ? undefined : finished.pickButton(strings.selfSource.chooseFinished)}
                />
              )}
            </>
          )}
        </div>
      </CreationWorkspace>
    </>
  )
}
