import { useStore } from '@nanostores/react'
import type React from 'react'
import { useEffect } from 'react'

import { VisualVersionPreview } from '@/features/media'
import { MediaReviewButton } from '@/features/media-review'
import { useAsyncLoader } from '@/shared/hooks/use-async-loader'
import { ArrowLeft } from '@/shared/lib/icons'
import { useStrings } from '@/shared/strings'
import { BTN_SUBTLE, CreationFeedback, type CreationFeedbackState, ErrorBanner, LoadingBlock } from '@/ui'
import type { VisualJob, VisualJobCommand } from '@protocol'

import { isAdvancingVisualState, visualJobCommands } from '../../../../../shared/visuals'

import { visualsApi } from './api'
import { $visualsJobs } from './state'
import type { VisualsCopy } from './visual-labels'
import { visualJobLabel, visualJobStatus } from './visual-labels'

const JOB_FEEDBACK: Record<VisualJob['state'], CreationFeedbackState> = {
  queued: 'working',
  running: 'working',
  paused: 'paused',
  cancelled: 'cancelled',
  failed: 'error',
  succeeded: 'success',
  unknown: 'unknown'
}

/** 库页的进行中区块与影像详情共用；状态展示与其它创作业务同为 CreationFeedback。 */
export function VisualJobRow({
  busy,
  job,
  onCommand,
  onOpen,
  t
}: {
  busy: boolean
  job: VisualJob
  onCommand: (command: VisualJobCommand) => void
  onOpen?: () => void
  t: VisualsCopy
}): React.JSX.Element {
  const queueText = useStrings().common.videoQueue

  const retryLabels = {
    recheck: t.jobRecheck,
    continue_video: t.jobContinueVideo,
    regenerate_video: t.jobRegenerateVideo
  }

  const labels: Record<VisualJobCommand, string> = {
    pause: t.jobPause,
    resume: job.failure_reason === 'result_download_failed' ? t.jobReceive : t.jobResume,
    cancel: t.jobCancel,
    retry: job.retry_mode ? retryLabels[job.retry_mode] : t.jobRetry
  }

  const state =
    job.stage === 'review_pending'
      ? 'review'
      : job.video_queue && JOB_FEEDBACK[job.state] === 'working'
        ? 'waiting'
        : JOB_FEEDBACK[job.state]

  const statusText = job.video_queue ? queueText[job.video_queue.state] : visualJobStatus(job, t)

  return (
    <CreationFeedback
      actions={
        <div className="flex flex-wrap gap-2">
          {onOpen && (
            <button className={BTN_SUBTLE} onClick={onOpen} type="button">
              {t.jobOpen}
            </button>
          )}
          {job.stage === 'review_pending' ? <MediaReviewButton jobId={job.id} /> : null}
          {visualJobCommands(job.state, job.failure_reason)
            .filter(command => job.stage !== 'review_pending' || command === 'cancel')
            .map(command => (
              <button
                className={BTN_SUBTLE}
                disabled={busy}
                key={command}
                onClick={() => onCommand(command)}
                type="button"
              >
                {labels[command]}
              </button>
            ))}
        </div>
      }
      description={job.error ?? statusText}
      state={state}
      title={visualJobLabel(job, t)}
    />
  )
}

export function VisualJobDetail({
  busy,
  jobId,
  onBack,
  onCommand
}: {
  busy: boolean
  jobId: string
  onBack: () => void
  onCommand: (job: VisualJob, command: VisualJobCommand, onChanged: () => void) => void
}): React.JSX.Element {
  const dict = useStrings()
  const t = dict.visuals
  const { data, error, isLoading, reload } = useAsyncLoader(() => visualsApi.job(jobId))
  const recent = useStore($visualsJobs).find(job => job.id === jobId)
  const job = recent && (!data || Date.parse(recent.updated_at) > Date.parse(data.updated_at)) ? recent : data
  const advancing = isAdvancingVisualState(job?.state)

  useEffect(() => {
    if (!advancing || isLoading) {
      return
    }

    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        reload()
      }
    }, 3000)

    return () => window.clearInterval(timer)
  }, [advancing, isLoading, reload])

  return (
    <div className="flex flex-col items-start gap-3">
      <button className={BTN_SUBTLE} onClick={onBack} type="button">
        <ArrowLeft aria-hidden="true" className="size-3.5" />
        {t.backToList}
      </button>
      {job ? (
        <>
          <VisualJobRow busy={busy} job={job} onCommand={command => onCommand(job, command, reload)} t={t} />
          {job.result_visual_id && job.result_version_id ? (
            <VisualVersionPreview
              id={job.result_visual_id}
              label={t.jobViewResult}
              summaryClassName={BTN_SUBTLE}
              versionId={job.result_version_id}
            />
          ) : null}
          {job.result_image_id && job.result_image_version_id && job.result_image_id !== job.result_visual_id ? (
            <VisualVersionPreview
              id={job.result_image_id}
              label={t.jobViewOpening}
              summaryClassName={BTN_SUBTLE}
              versionId={job.result_image_version_id}
            />
          ) : null}
        </>
      ) : error ? (
        <ErrorBanner message={t.jobLoadFailed} onRetry={reload} retryLabel={dict.common.retry} />
      ) : (
        <LoadingBlock label={t.loading} />
      )}
    </div>
  )
}
