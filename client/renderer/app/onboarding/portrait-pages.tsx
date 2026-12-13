import { useStore } from '@nanostores/react'
import { type ComponentProps, useState } from 'react'

import { $regenFeedback, ExternalImageGuidance, FullbodyReferencePanel, useFinishedImage } from '@/features/character'
import { useStrings } from '@/shared/strings'
import { BTN_SUBTLE, CreationActionBar, CreationFeedback, CreationWorkspace, Disclosure } from '@/ui'

import { EditAvatarButton, ONBOARDING_PRIMARY_BUTTON, PortraitPanel, RegenFeedbackInput } from './onboarding-components'
import styles from './onboarding.module.css'
import type { Phase } from './stage'
import type { OnboardingPortrait } from './use-onboarding-portrait'

type GuidanceProps = Omit<ComponentProps<typeof ExternalImageGuidance>, 'description'>

function AvatarGuidance(props: GuidanceProps) {
  const description = useStore($regenFeedback)

  return <ExternalImageGuidance {...props} description={description} />
}

interface PortraitPagesProps {
  phase: Phase
  name?: string
  onBack: () => void
  onContinue: () => void
  portrait: OnboardingPortrait
}

export function PortraitPages({
  phase,
  name,
  onBack,
  onContinue,
  portrait: p
}: PortraitPagesProps): React.JSX.Element | null {
  const dict = useStrings()
  const t = dict.onboarding
  const [readyPreview, setReadyPreview] = useState<OnboardingPortrait['preview']>(null)
  const [preparingGuide, setPreparingGuide] = useState(false)
  const { activeAvatarId, preview, issue, action, refImage, presentationRef } = p
  const busy = !!action
  const blocked = busy || p.reloadRequired

  const finished = useFinishedImage({
    adopt: p.adoptAvatarSeed,
    confirmLabel: dict.selfSource.confirmAvatar,
    disabled: phase !== 'portrait' || blocked || preparingGuide,
    hint: t.ownImageHint,
    recover: p.checkAvatarUpload
  })

  if (phase === 'fullbody-reference') {
    return activeAvatarId ? (
      <FullbodyReferencePanel avatarId={activeAvatarId} key={activeAvatarId} onBack={onBack} onContinue={onContinue} />
    ) : (
      <CreationFeedback
        actions={
          <button className={BTN_SUBTLE} onClick={onBack} type="button">
            {t.portraitBack}
          </button>
        }
        state="error"
        title={t.portraitRequired}
      />
    )
  }

  if (phase !== 'portrait' && phase !== 'portrait-avatar' && phase !== 'hatching') {
    return null
  }

  const portraitUrl = preview?.url ?? null
  const initialBusy = blocked || finished.working || preparingGuide

  const creationFeedback = busy ? (
    <CreationFeedback
      description={portraitUrl ? dict.creation.preserveCurrent : dict.creation.inputLocked}
      state="working"
      title={
        action === 'confirm' ? dict.common.saving : phase === 'hatching' ? t.portraitGenerating : dict.creation.working
      }
    />
  ) : issue ? (
    <CreationFeedback
      actions={
        <button className={BTN_SUBTLE} onClick={() => void p.generate('reload')} type="button">
          {dict.creation.retryLoad}
        </button>
      }
      description={issue.message}
      state={issue.kind === 'unknown' ? 'unknown' : 'error'}
      title={issue.kind === 'unknown' ? dict.creation.unknown : t.portraitFailed}
    />
  ) : (
    <CreationFeedback state="review" title={dict.creation.review} />
  )

  return (
    <CreationWorkspace
      footer={
        phase === 'portrait' && finished.selected ? (
          <CreationActionBar description={finished.error}>{finished.actions}</CreationActionBar>
        ) : phase === 'portrait' ? (
          <CreationActionBar description={finished.error || (action === 'confirm' && creationFeedback)}>
            <div className={styles.navigation}>
              <button
                className="text-body transition hover:text-strong disabled:opacity-40"
                disabled={initialBusy}
                onClick={onBack}
                type="button"
              >
                {t.portraitBack}
              </button>
              <button
                className={`ml-auto ${ONBOARDING_PRIMARY_BUTTON}`}
                disabled={initialBusy}
                onClick={() => void p.generate('generate')}
                type="button"
              >
                {dict.selfSource.generateAvatar}
              </button>
              {finished.pickButton()}
            </div>
          </CreationActionBar>
        ) : phase === 'portrait-avatar' ? (
          <CreationActionBar description={creationFeedback}>
            <div className={styles.navigation}>
              <button
                className="text-body transition hover:text-strong disabled:opacity-40"
                disabled={blocked}
                onClick={onBack}
                type="button"
              >
                {t.portraitBack}
              </button>
              <button
                className={`ml-auto ${ONBOARDING_PRIMARY_BUTTON}`}
                disabled={!preview || readyPreview !== preview || preview.id !== activeAvatarId || blocked || !!issue}
                onClick={() => void p.seal()}
                type="button"
              >
                {t.portraitConfirm}
              </button>
            </div>
          </CreationActionBar>
        ) : (
          <CreationActionBar description={creationFeedback}>{null}</CreationActionBar>
        )
      }
      imageDropTarget={finished.dropTarget}
    >
      <div className="space-y-4">
        {phase === 'portrait' && finished.selected && finished.preview}
        {phase === 'portrait' && !finished.selected && (
          <div>
            <h2 className={styles.questionTitle}>{t.portraitIdeaTitle}</h2>
            <p className="mt-1 text-xs text-body">{t.portraitIdeaHint}</p>

            <div className="mt-3 space-y-1">
              <label className="text-xs text-body" htmlFor="onboarding-portrait-description">
                {t.portraitDescriptionLabel}
              </label>
              <RegenFeedbackInput disabled={initialBusy} id="onboarding-portrait-description" initial />
            </div>

            <Disclosure
              bodyClassName="space-y-1"
              className="mt-3 rounded-xl border border-line-hairline bg-fill-trough p-3"
              open={refImage ? true : undefined}
              summaryClassName="text-xs text-body"
              title={t.referenceSummary}
              variant="bordered"
            >
              <p className="mt-1 text-[11px] text-muted">{t.referenceHint}</p>
              <div className="mt-2 flex items-center gap-2">
                {refImage && (
                  <img alt={t.referenceAlt} className="size-12 rounded-md object-contain" src={refImage.previewUrl} />
                )}
                <button
                  className="text-xs text-strong"
                  disabled={initialBusy}
                  onClick={() => void p.pick()}
                  type="button"
                >
                  {refImage ? t.replaceReference : t.addReference}
                </button>
                {refImage && (
                  <button
                    className="text-xs text-muted"
                    disabled={initialBusy}
                    onClick={() => p.updateRefImage(null)}
                    type="button"
                  >
                    {t.removeReference}
                  </button>
                )}
              </div>
            </Disclosure>

            {activeAvatarId != null && portraitUrl && (
              <div className="mt-3 flex items-center gap-3 rounded-xl border border-line-hairline p-3">
                <img alt={t.previousAvatarAlt} className="size-12 rounded-lg object-contain" src={portraitUrl} />
                <button
                  className="text-xs text-body transition hover:text-strong disabled:opacity-40"
                  disabled={initialBusy || preview?.id !== activeAvatarId}
                  onClick={() => void p.seal(true)}
                  type="button"
                >
                  {t.keepAvatar}
                </button>
              </div>
            )}
            {issue && (
              <p className="mt-3 text-xs text-danger-fg" role="alert">
                {issue.message}
              </p>
            )}

            {finished.pickerHint}
            <AvatarGuidance
              busy={blocked || finished.working}
              cacheKey="avatar"
              fetchInstructions={p.fetchAvatarPrompt}
              onPreparing={setPreparingGuide}
              reference={refImage}
              uploadAction={finished.pickButton(dict.selfSource.chooseFinished)}
            />
          </div>
        )}

        {(phase === 'portrait-avatar' || (phase === 'hatching' && portraitUrl)) && (
          <div className="space-y-4">
            <h2 className={styles.questionTitle}>{t.confirmTitle}</h2>
            <PortraitPanel
              blocked={blocked}
              name={name?.trim() || t.defaultName}
              onPreviewReady={setReadyPreview}
              portrait={p}
            />
          </div>
        )}

        {phase === 'portrait-avatar' && (
          <Disclosure
            bodyClassName="space-y-3"
            className="rounded-xl border border-line-hairline p-3"
            open={!portraitUrl ? true : undefined}
            summaryClassName="mb-3 text-xs text-body"
            title={t.adjustSummary}
            variant="bordered"
          >
            <RegenFeedbackInput disabled={busy} />
            <div className="mt-3 flex flex-wrap items-center gap-3 text-xs">
              <button
                className="text-body transition hover:text-strong disabled:opacity-40"
                disabled={blocked}
                onClick={() => void p.generate('regenerate')}
                type="button"
              >
                {t.regenerate}
              </button>
              <EditAvatarButton
                busy={blocked}
                disabledByReference={Boolean(refImage || presentationRef)}
                onEdit={() => void p.generate('edit')}
              />
              <button
                className="text-body transition hover:text-strong disabled:opacity-40"
                disabled={busy}
                onClick={() => void p.generate('reload')}
                type="button"
              >
                {t.reload}
              </button>
            </div>
            <div className="mt-2 space-y-2 text-xs">
              {refImage && (
                <div className="flex items-center gap-2">
                  <img
                    alt={t.shapeReferenceAlt}
                    className="h-9 w-9 rounded-md object-cover"
                    src={refImage.previewUrl}
                  />
                  <span className="text-[11px] text-muted">{t.shapeReferenceHint}</span>
                  <button
                    className="ml-auto text-muted transition hover:text-strong"
                    disabled={busy}
                    onClick={() => p.updateRefImage(null)}
                    type="button"
                  >
                    {t.removeReference}
                  </button>
                </div>
              )}
              <div className="flex items-center gap-2">
                <button
                  className="rounded-full border border-dashed border-line-standard px-3 py-1 text-body transition hover:bg-fill-hover"
                  disabled={blocked}
                  onClick={() => void p.pick(!!refImage)}
                  type="button"
                >
                  {!refImage
                    ? t.shapeReference
                    : presentationRef
                      ? t.replaceCompositionReference
                      : t.compositionReference}
                </button>
                {presentationRef && (
                  <>
                    <img
                      alt={t.compositionReferenceAlt}
                      className="h-9 w-9 rounded-md object-cover"
                      src={presentationRef.previewUrl}
                    />
                    <span className="text-[10px] text-faint">{t.compositionReferenceHint}</span>
                    <button
                      className="ml-auto text-muted transition hover:text-strong"
                      disabled={busy}
                      onClick={() => p.setPresentationRef(null)}
                      type="button"
                    >
                      {t.removeReference}
                    </button>
                  </>
                )}
              </div>
            </div>
          </Disclosure>
        )}
      </div>
    </CreationWorkspace>
  )
}
