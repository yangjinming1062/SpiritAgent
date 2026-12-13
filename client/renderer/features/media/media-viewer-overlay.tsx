import { useStore } from '@nanostores/react'
import { atom } from 'nanostores'
import { type RefObject, useEffect } from 'react'

import { registerStorageClearHandler } from '@/shared/lib/storage'
import { PortraitLightbox } from '@/ui/portrait-lightbox'
import { PreviewDialog } from '@/ui/preview-dialog'
import type { ChatMediaItem } from '@protocol'

import { InlineMedia, MediaStatus } from './inline-media'
import { useResolvedMediaSrc } from './media-src'
import type { VideoPosition } from './video-surface'

interface Viewer {
  item: ChatMediaItem
  ownerViewId?: string
  position?: VideoPosition
}

const $mediaViewer = atom<Viewer | null>(null)
const closeMediaViewer = () => $mediaViewer.set(null)

registerStorageClearHandler(closeMediaViewer)

export function openMediaViewer(item: ChatMediaItem, ownerViewId?: string, position?: VideoPosition): void {
  $mediaViewer.set({ item, ownerViewId, position })
}

interface ViewerProps {
  windowId?: number
  containerRef?: RefObject<HTMLElement | null>
  viewId?: string
}

export function MediaViewerOverlay({ viewId, ...props }: ViewerProps) {
  const viewer = useStore($mediaViewer)
  useEffect(
    () => () => {
      if (viewId !== undefined && $mediaViewer.get()?.ownerViewId === viewId) {
        closeMediaViewer()
      }
    },
    [viewId]
  )

  return viewer && (viewId === undefined || viewer.ownerViewId === viewId) ? (
    <MediaViewer {...props} {...viewer} key={`${viewer.item.type}:${viewer.item.url}`} />
  ) : null
}

function MediaViewer({ item, position, containerRef, windowId }: Viewer & ViewerProps) {
  const image = useResolvedMediaSrc({ type: 'image', url: item.type === 'image' ? item.url : '' })
  const props = { containerRef, windowId, onClose: closeMediaViewer }

  if (item.type === 'image' && image.src) {
    return (
      <PortraitLightbox {...props} name="" onError={image.onError} url={image.src}>
        {item.audio_url ? <InlineMedia alt="" audioUrl={null} mediaType="audio" url={item.audio_url} /> : null}
      </PortraitLightbox>
    )
  }

  return (
    <PreviewDialog {...props}>
      <div className="flex min-h-0 max-w-full flex-1 items-center justify-center p-3 pt-0">
        {item.type === 'image' ? (
          <MediaStatus media={image} />
        ) : (
          <InlineMedia
            alt=""
            audioUrl={item.audio_url ?? null}
            autoPlay
            mediaType={item.type}
            position={position}
            url={item.url}
          />
        )}
      </div>
    </PreviewDialog>
  )
}
