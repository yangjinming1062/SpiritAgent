import type React from 'react'
import { useState } from 'react'

import { useAsyncLoader } from '@/shared/hooks/use-async-loader'
import { requestResource } from '@/shared/lib/resource-request'
import { useStrings } from '@/shared/strings'
import { ErrorBanner, LoadingBlock } from '@/ui'

import { InlineMedia } from './inline-media'

interface VersionRef {
  id: string
  versionId: string
}

function VersionMedia({ id, versionId }: VersionRef): React.JSX.Element {
  const strings = useStrings()

  const { data, isLoading, reload } = useAsyncLoader(() =>
    requestResource('companion_visuals.get_visual_version', { path: { visual_id: id, version_id: versionId } })
  )

  if (isLoading) {
    return <LoadingBlock label={strings.common.loading} />
  }

  if (!data) {
    return <ErrorBanner message={strings.chat.media.loadFailed} onRetry={reload} retryLabel={strings.common.retry} />
  }

  return (
    <>
      <p className="my-1 text-xs text-muted">{strings.visuals.versionMark(data.version)}</p>
      <InlineMedia
        alt={data.description || data.title}
        audioUrl={null}
        mediaType={data.media_kind}
        url={data.media_url}
      />
    </>
  )
}

export function VisualVersionPreview({
  id,
  versionId,
  label,
  className,
  summaryClassName
}: VersionRef & { label: string; className?: string; summaryClassName?: string }): React.JSX.Element {
  const [open, setOpen] = useState(false)

  return (
    <details className={className} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className={summaryClassName}>{label}</summary>
      {open && <VersionMedia id={id} key={versionId} versionId={versionId} />}
    </details>
  )
}
