import type React from 'react'

import { MediaReviewButton } from '@/features/media-review'
import { useAsyncLoader } from '@/shared/hooks/use-async-loader'
import { useResourceRefresh } from '@/shared/hooks/use-reconnect-reload'
import { requestResource } from '@/shared/lib/resource-request'
import { useStrings } from '@/shared/strings'
import { ErrorBanner, LibraryStatusBanner } from '@/ui'

import { validOutfitReviews } from '../../../../../shared/media-review'

export function OutfitReviewTasks(): React.JSX.Element {
  const dict = useStrings()

  const {
    data: jobs,
    error,
    reload
  } = useAsyncLoader(async () => {
    const value = await requestResource('media.get_outfit_review_jobs')

    if (!validOutfitReviews(value)) {
      throw new Error('Invalid outfit reviews')
    }

    return value
  })

  useResourceRefresh('media.review.updated', null, reload)

  if (error) {
    return (
      <ErrorBanner
        className="px-3 pt-3"
        message={dict.living.outfit.loadFailed}
        onRetry={reload}
        retryLabel={dict.common.retry}
      />
    )
  }

  return (
    <LibraryStatusBanner
      candidates={[
        jobs?.length
          ? {
              state: 'review' as const,
              title: dict.creation.review,
              description: jobs.find(job => job.slots[0]?.error)?.slots[0]?.error,
              actions: jobs.map(job => <MediaReviewButton jobId={job.id} key={job.id} onChanged={reload} />)
            }
          : null
      ]}
      className="px-3 pt-3"
    />
  )
}
