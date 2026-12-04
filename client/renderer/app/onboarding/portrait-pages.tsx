import { useStore } from '@nanostores/react'
import { useState } from 'react'

import type { OnboardingAnswers } from '@/features/character'
import { $regenFeedback, ExternalImageGuidance, FullbodyReferencePanel, useFinishedImage } from '@/features/character'
import { useStrings } from '@/shared/strings'
import { BTN_SUBTLE, CreationActionBar, CreationFeedback, CreationWorkspace, Disclosure } from '@/ui'

import type { Phase } from './back-transition'
import { EditAvatarButton, ONBOARDING_PRIMARY_BUTTON, PortraitPanel, RegenFeedbackInput } from './onboarding-components'
import styles from './onboarding.module.css'
import type { OnboardingPortrait } from './use-onboarding-portrait'

interface PortraitPagesProps {
  phase: Phase
  answers: OnboardingAnswers
  hint: string | null
  onBack: () => void
  portrait: OnboardingPortrait
}

export function PortraitPages({
  phase,
  answers,
  hint,
  onBack,
  portrait
}: PortraitPagesProps): React.JSX.Element | null {
  const dict = useStrings()
  const t = dict.onboarding
  const [readyPreviewUrl, setReadyPreviewUrl] = useState<string | null>(null)

  const {
    activeAvatarId,
    sealingPortrait,
    portraitUrl,
    portraitPreviewId,
    portraitPanelHint,
    setPortraitPanelHint,
    refImage,
    presentationRef,
    setPresentationRef,
    updateRefImage,
    avatarBusy,
    portraitResultUnknown,
    portraitPreviewUnavailable,
    startAiHatching,
    currentHistoryItems,
    onSelectHistoryEntry,
    pickReferenceImage,
    pickPresentationImage,
    fetchAvatarPrompt,
    adoptAvatarSeed,
    checkAvatarUpload,
    sealPortrait,
    continueCurrentPortrait,
    confirmFullbody,
    regenerateAvatarPortrait,
    editAvatarPortrait,
    reloadAvatarPortrait,
    portraitSelectedIdx
  } = portrait

  const portraitDescription = useStore($regenFeedback)
  const [preparingGuide, setPreparingGuide] = useState(false)

  const finished = useFinishedImage({
    adopt: adoptAvatarSeed,
    confirmLabel: dict.selfSource.confirmAvatar,
    disabled: phase !== 'portrait-generate' || avatarBusy || sealingPortrait || preparingGuide,
    hint: t.ownImageHint,
    recover: checkAvatarUpload
  })

  if (phase === 'fullbody-reference' && activeAvatarId != null) {
    return (
      <FullbodyReferencePanel
        avatarId={activeAvatarId}
        key={activeAvatarId}
        onBack={onBack}
        onContinue={confirmFullbody}
      />
    )
  }

  if (phase !== 'portrait-generate' && phase !== 'portrait-avatar' && phase !== 'hatching') {
    return null
  }

  const generationBlocked = avatarBusy || sealingPortrait || portraitResultUnknown || portraitPreviewUnavailable

  const creationFeedback = (phase === 'hatching' || phase === 'portrait-avatar' || sealingPortrait) && (
    <CreationFeedback
      actions={
        portraitPanelHint ? (
          <button
            className={BTN_SUBTLE}
            disabled={avatarBusy || sealingPortrait}
            onClick={() => void reloadAvatarPortrait()}
            type="button"
          >
            {dict.creation.retryLoad}
          </button>
        ) : undefined
      }
      description={
        avatarBusy || sealingPortrait
          ? `${dict.creation.inputLocked} ${portraitUrl ? dict.creation.preserveCurrent : ''}`
          : portraitPanelHint || t.portraitPreviewHint
      }
      state={
        phase === 'hatching' || avatarBusy || sealingPortrait
          ? 'working'
          : portraitPanelHint
            ? portraitResultUnknown
              ? 'unknown'
              : 'error'
            : 'review'
      }
      title={
        sealingPortrait
          ? dict.common.saving
          : phase === 'hatching'
            ? hint || t.portraitGenerating
            : avatarBusy
              ? dict.creation.working
              : portraitPanelHint
                ? portraitResultUnknown
                  ? dict.creation.unknown
                  : t.portraitFailed
                : dict.creation.review
      }
    />
  )

  return (
    <>
      <CreationWorkspace
        footer={
          phase === 'portrait-generate' && finished.selected ? (
            <CreationActionBar description={finished.error}>{finished.actions}</CreationActionBar>
          ) : phase === 'portrait-generate' ? (
            <CreationActionBar description={finished.error || creationFeedback}>
              <div className={styles.navigation}>
                <button
                  className="text-body transition hover:text-strong disabled:opacity-40"
                  disabled={sealingPortrait || finished.working || preparingGuide}
                  onClick={onBack}
                  type="button"
                >
                  {t.portraitBack}
                </button>
                <button
                  className={`ml-auto ${ONBOARDING_PRIMARY_BUTTON}`}
                  disabled={sealingPortrait || finished.working || preparingGuide}
                  onClick={() => void startAiHatching()}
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
                  disabled={avatarBusy || sealingPortrait}
                  onClick={onBack}
                  type="button"
                >
                  {t.portraitBack}
                </button>
                <button
                  className={`ml-auto ${ONBOARDING_PRIMARY_BUTTON}`}
                  disabled={
                    !portraitUrl ||
                    readyPreviewUrl !== portraitUrl ||
                    portraitPreviewId == null ||
                    portraitPreviewId !== activeAvatarId ||
                    avatarBusy ||
                    sealingPortrait ||
                    Boolean(portraitPanelHint)
                  }
                  onClick={() => void sealPortrait()}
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
          {phase === 'portrait-generate' && finished.selected && finished.preview}
          {phase === 'portrait-generate' && !finished.selected && (
            <div>
              <h2 className={styles.questionTitle}>{t.portraitIdeaTitle}</h2>
              <p className="mt-1 text-xs text-body">{t.portraitIdeaHint}</p>

              <div className="mt-3 space-y-1">
                <label className="text-xs text-body" htmlFor="onboarding-portrait-description">
                  {t.portraitDescriptionLabel}
                </label>
                <RegenFeedbackInput id="onboarding-portrait-description" initial />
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
                  <button className="text-xs text-strong" onClick={() => void pickReferenceImage()} type="button">
                    {refImage ? t.replaceReference : t.addReference}
                  </button>
                  {refImage && (
                    <button className="text-xs text-muted" onClick={() => updateRefImage(null)} type="button">
                      {t.removeReference}
                    </button>
                  )}
                </div>
                {hint && <p className="mt-2 text-xs text-strong">{hint}</p>}
              </Disclosure>

              {activeAvatarId != null && portraitUrl && (
                <div className="mt-3 flex items-center gap-3 rounded-xl border border-line-hairline p-3">
                  <img alt={t.previousAvatarAlt} className="size-12 rounded-lg object-contain" src={portraitUrl} />
                  <button
                    className="text-xs text-body transition hover:text-strong disabled:opacity-40"
                    disabled={avatarBusy || sealingPortrait}
                    onClick={() => void continueCurrentPortrait()}
                    type="button"
                  >
                    {t.keepAvatar}
                  </button>
                </div>
              )}
              {portraitPanelHint && (
                <p className="mt-3 text-xs text-danger-fg" role="alert">
                  {portraitPanelHint}
                </p>
              )}

              {finished.pickerHint}
              <ExternalImageGuidance
                busy={avatarBusy || sealingPortrait || finished.working}
                cacheKey="avatar"
                description={portraitDescription}
                fetchInstructions={fetchAvatarPrompt}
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
                avatarUrl={portraitUrl}
                history={currentHistoryItems}
                name={answers.name?.trim() || t.defaultName}
                onPreviewReady={setReadyPreviewUrl}
                onSelectEntry={avatarBusy || sealingPortrait ? undefined : onSelectHistoryEntry}
                selectedIdx={portraitSelectedIdx}
              />
            </div>
          )}

          {phase === 'portrait-avatar' && (
            <div className="mt-4">
              <>
                <Disclosure
                  bodyClassName="space-y-3"
                  className="rounded-xl border border-line-hairline p-3"
                  open={!portraitUrl ? true : undefined}
                  summaryClassName="mb-3 text-xs text-body"
                  title={t.adjustSummary}
                  variant="bordered"
                >
                  <RegenFeedbackInput disabled={avatarBusy || sealingPortrait} />
                  <div className="mt-3 flex flex-wrap items-center gap-3 text-xs">
                    <button
                      className="text-body transition hover:text-strong disabled:opacity-40"
                      disabled={generationBlocked}
                      onClick={() => {
                        setPortraitPanelHint(null)
                        void regenerateAvatarPortrait()
                      }}
                      type="button"
                    >
                      {t.regenerate}
                    </button>
                    <EditAvatarButton
                      busy={generationBlocked}
                      disabledByReference={Boolean(refImage || presentationRef)}
                      onEdit={() => {
                        setPortraitPanelHint(null)
                        void editAvatarPortrait()
                      }}
                    />
                    <button
                      className="text-body transition hover:text-strong disabled:opacity-40"
                      disabled={avatarBusy || sealingPortrait}
                      onClick={() => void reloadAvatarPortrait()}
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
                          disabled={avatarBusy || sealingPortrait}
                          onClick={() => updateRefImage(null)}
                          type="button"
                        >
                          {t.removeReference}
                        </button>
                      </div>
                    )}
                    <div className="flex items-center gap-2">
                      <button
                        className="rounded-full border border-dashed border-line-standard px-3 py-1 text-body transition hover:bg-fill-hover"
                        disabled={generationBlocked}
                        onClick={() => void (refImage ? pickPresentationImage() : pickReferenceImage())}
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
                            disabled={avatarBusy || sealingPortrait}
                            onClick={() => setPresentationRef(null)}
                            type="button"
                          >
                            {t.removeReference}
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </Disclosure>
              </>
            </div>
          )}
        </div>
      </CreationWorkspace>
    </>
  )
}
