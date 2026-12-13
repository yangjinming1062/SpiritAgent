import { useState } from 'react'

import { DeferredMedia, MediaPreview, useResolvedMediaSrc, VideoSurface } from '@/features/media'
import { ImageLightboxButton } from '@/ui'

import { LifeMediaError, LifeMediaPlay, type LifeMediaTile } from '../../../../../shared/life-media'

type TileProps = React.ComponentProps<LifeMediaTile>

function LifePhoto({ item, t }: Pick<TileProps, 'item' | 't'>) {
  return (
    <MediaPreview type="image" url={item.url}>
      {({ status, src, onError, onRetry }) =>
        status === 'failed' ? (
          <LifeMediaError label={t.failed} onRetry={onRetry} retry={t.retry} />
        ) : src ? (
          <ImageLightboxButton
            ariaLabel={item.alt ? `${t.openImage} · ${item.alt}` : t.openImage}
            className="life-media-button"
            name={item.alt}
            url={src}
          >
            <img alt={item.alt} className="life-media-surface" onError={onError} src={src} />
          </ImageLightboxButton>
        ) : null
      }
    </MediaPreview>
  )
}

function pauseOtherLifeVideos(playing: HTMLVideoElement): void {
  if (playing.paused) {
    return
  }

  playing.ownerDocument.querySelectorAll<HTMLVideoElement>('.life-media video').forEach(video => {
    if (video !== playing && !video.paused) {
      video.pause()
    }
  })
}

function LifeVideo({ item, t }: Pick<TileProps, 'item' | 't'>) {
  const [requested, setRequested] = useState(false)
  const poster = useResolvedMediaSrc({ type: 'image', url: item.poster_url ?? '' })
  const posterSrc = poster.status === 'ready' ? poster.src : undefined

  if (!requested) {
    return (
      <LifeMediaPlay label={item.alt ? `${t.playVideo} · ${item.alt}` : t.playVideo} onClick={() => setRequested(true)}>
        {posterSrc && <img alt="" className="life-media-surface" onError={poster.onError} src={posterSrc} />}
      </LifeMediaPlay>
    )
  }

  return (
    <MediaPreview type="video" url={item.url}>
      {({ status, src, onError, onRetry }) =>
        status === 'failed' ? (
          <LifeMediaError label={t.failed} onRetry={onRetry} retry={t.retry} />
        ) : src ? (
          <VideoSurface
            autoPlay
            className="life-media-surface"
            frameClassName="life-media-surface"
            onError={onError}
            onPlay={pauseOtherLifeVideos}
            poster={posterSrc}
            src={src}
          />
        ) : (
          <span className="life-media-loading" role="status">
            {t.loading}
          </span>
        )
      }
    </MediaPreview>
  )
}

function LifeThumbnail({ item }: Pick<TileProps, 'item'>) {
  const preview = useResolvedMediaSrc({
    type: 'image',
    url: (item.kind === 'video' ? item.poster_url : item.url) ?? ''
  })

  if (preview.status !== 'ready') {
    return null
  }

  return <img alt={item.alt} className="life-media-surface" onError={preview.onError} src={preview.src} />
}

export const DesktopLifeMediaTile: LifeMediaTile = ({ active, item, t }) => (
  <DeferredMedia active={active} className="life-media-surface" retain>
    {item.kind === 'video' ? <LifeVideo item={item} t={t} /> : <LifePhoto item={item} t={t} />}
  </DeferredMedia>
)

export const DesktopLifeThumbnail: LifeMediaTile = ({ active, item }) => (
  <DeferredMedia active={active} className="life-media-surface">
    <LifeThumbnail item={item} />
  </DeferredMedia>
)
