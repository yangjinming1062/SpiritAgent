import { useCallback, useEffect, useRef, useState } from 'react'

import type { ApiArguments, ApiResponse } from './api'
import type { ApiSchemas } from './api.generated'
import { manualMediaRequest, type MediaReviewCopy, validReviewJob } from './media-review'

type Operation = 'media.get_media_job' | 'media.manually_handle_media'
type ManualRequest = ApiSchemas['MediaManualRequest']
interface ReviewApi {
  captureScope?: () => (() => boolean) | null
  invoke<K extends Operation>(operation: K, ...args: ApiArguments<K>): Promise<ApiResponse<K>>
}

const invalid = new Error('Invalid media review response')
const failure = (cause: unknown) => (cause instanceof Error && cause.message ? cause : invalid)

interface ReviewState {
  active?: () => boolean
  busy: boolean
  reload: boolean
  pending?: ManualRequest
  notifyParent: boolean
  job?: ApiSchemas['MediaJobView']
}

export function useMediaJobReview(
  api: ReviewApi,
  jobId: string,
  copy: MediaReviewCopy,
  onChanged?: () => void | Promise<void>
) {
  const [job, setJob] = useState<ApiSchemas['MediaJobView'] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const owner = useRef<ReviewState | null>(null)
  const run = useCallback(
    async function load(body?: ManualRequest, changed?: () => void | Promise<void>) {
      const current = owner.current
      if (!current || current.active?.() === false) {
        return
      }
      const live = () => owner.current === current && current.active?.() !== false
      if (current.busy) {
        if (!body) {
          current.reload = true
        }
        return
      }
      current.busy = true
      setBusy(true)
      if (body || !current.pending) {
        setError(null)
      }
      const path = { job_id: jobId }
      const check = (next: ApiSchemas['MediaJobView']) => {
        if (
          !validReviewJob(next) ||
          next.id !== jobId ||
          (current.job && (next.kind !== current.job.kind || next.revision < current.job.revision))
        ) {
          throw invalid
        }
        return next
      }
      const read = async () => check(await api.invoke('media.get_media_job', { path }))
      const refreshParent = async () => {
        if (current.notifyParent) {
          await changed?.()
          current.notifyParent = false
        }
      }
      try {
        let updated: ApiSchemas['MediaJobView']
        if (body) {
          current.pending = body
          try {
            updated = check(await api.invoke('media.manually_handle_media', { path, body }))
            if (updated.revision <= body.expected_revision) {
              throw invalid
            }
          } catch (cause) {
            if (!live()) {
              return
            }
            setError(failure(cause))
            updated = await read()
          }
        } else {
          await refreshParent()
          if (!live()) {
            return
          }
          updated = await read()
        }
        if (!live()) {
          return
        }
        current.job = updated
        setJob(updated)
        // 原修订未推进时，同一操作沿用请求身份。重读只核对状态，不重放提交。
        if (current.pending && updated.revision > current.pending.expected_revision) {
          if (!body) {
            setError(null)
          }
          current.pending = undefined
          current.notifyParent = true
        }
        await refreshParent()
      } catch (cause) {
        if (live()) {
          setError(failure(cause))
        }
      } finally {
        current.busy = false
        if (live()) {
          if (current.reload) {
            current.reload = false
            void load(undefined, changed)
          } else {
            setBusy(false)
          }
        }
      }
    },
    [api, jobId]
  )

  useEffect(() => {
    setJob(null)
    const active = api.captureScope?.()
    if (active === null) {
      setBusy(false)
      setError(invalid)
      return
    }
    owner.current = { active, busy: false, reload: false, notifyParent: false }
    void run()
    return () => {
      owner.current = null
    }
  }, [api, run])

  const change = (slot: number, action: ManualRequest['action'], candidateId?: string) => {
    if (job?.id === jobId && owner.current && !owner.current.busy) {
      void run(manualMediaRequest(job, slot, action, candidateId, owner.current.pending), onChanged)
    }
  }
  return {
    job,
    busy,
    error: error === invalid ? copy.invalid : (error?.message ?? ''),
    approve: (slot: number, candidateId: string) => change(slot, 'approve', candidateId),
    regenerate: (slot: number) => change(slot, 'regenerate'),
    reload: () => void run(undefined, onChanged)
  }
}
