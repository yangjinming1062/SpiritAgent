import { useEffect, useMemo, useState } from 'react'

import { useLatestRef } from '@/shared/hooks/use-latest-ref'
import { log } from '@/shared/lib/log'
import { acquireMedia, type MediaLease } from '@/shared/lib/media-cache'
import { currentClearEpoch } from '@/shared/lib/storage'
import { fileApi } from '@/shared/platform/desktop'
import { assetKey } from '@client-shared/asset-url'
import type { ChatMediaItem } from '@protocol'

type Source = { key: string; type: ChatMediaItem['type']; epoch: number; localFile: boolean }
type Resolution = { source: Source; src: string | null }

export function useResolvedMediaSrc({ type, url }: ChatMediaItem, localFile = false) {
  const [resolved, setResolved] = useState<Resolution | null>(null)
  const epoch = currentClearEpoch()
  const key = localFile || url.startsWith('data:') ? url : assetKey(url)
  const latest = useLatestRef(url)
  const item = useMemo(() => ({ type, key, epoch, localFile }), [type, key, epoch, localFile])
  const [retry, setRetry] = useState<{ item: Source } | null>(null)
  const source = useMemo(() => ({ ...item, reload: retry?.item === item }), [item, retry])

  useEffect(() => {
    const url = latest.current

    if (!url) {
      return
    }

    let cancelled = false
    let lease: MediaLease | undefined
    const isCurrent = () => !cancelled && epoch === currentClearEpoch()

    async function load(): Promise<void> {
      try {
        let src: string | null

        if (url.startsWith('data:')) {
          src = url
        } else if (localFile && type === 'image') {
          src = await fileApi().readFileDataUrl(url)
        } else {
          lease = await acquireMedia(type, { url, reload: source.reload })

          if (!isCurrent()) {
            lease.release()

            return
          }

          src = lease.url
        }

        if (!src) {
          throw new Error('Media asset returned no data')
        }

        if (isCurrent()) {
          setResolved({ source, src })
        }
      } catch (error) {
        if (isCurrent()) {
          log.warn('media', 'Media source could not be loaded:', error)
          setResolved({ source, src: null })
        }
      }
    }

    void load()

    return () => {
      cancelled = true
      lease?.release()
    }
  }, [type, latest, localFile, epoch, source])

  const value = resolved?.source === source ? resolved.src : undefined

  const actions = {
    onError: () => setResolved(previous => (previous?.source === source ? { source, src: null } : previous)),
    onRetry: () => setRetry({ item })
  }

  if (value === undefined) {
    return { ...actions, status: 'loading' as const, src: undefined }
  }

  if (value === null) {
    return { ...actions, status: 'failed' as const, src: undefined }
  }

  return { ...actions, status: 'ready' as const, src: value }
}
