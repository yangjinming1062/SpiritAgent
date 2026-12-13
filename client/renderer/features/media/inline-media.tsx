import { useEffect, useRef } from 'react'

import { usePanelActivity } from '@/shared/context/panel-activity'
import { log } from '@/shared/lib/log'
import { cn } from '@/shared/lib/utils'
import { useStrings } from '@/shared/strings'
import type { ChatMediaItem } from '@protocol'

import { useResolvedMediaSrc } from './media-src'
import { type VideoPosition, VideoSurface } from './video-surface'

// 先按对话栏宽度为缩略图占位，迟到的解码结果不会挤走正在阅读的正文。
const thumbnailHeight = 'h-[clamp(9rem,45cqw,14rem)]'

export function MediaStatus({ media }: { media: ReturnType<typeof useResolvedMediaSrc> }) {
  const t = useStrings()
  const failed = media.status === 'failed'

  return (
    <span
      className="flex min-h-16 w-40 max-w-full flex-wrap items-center justify-center gap-2 rounded-lg border border-line-standard bg-fill-faint px-2 py-3 text-center text-xs"
      role={failed ? 'alert' : 'status'}
    >
      {failed ? (
        <>
          {t.chat.media.loadFailed}
          <button className="rounded px-2 py-1 underline underline-offset-2" onClick={media.onRetry} type="button">
            {t.common.retry}
          </button>
        </>
      ) : (
        t.common.loading
      )}
    </span>
  )
}

export function InlineMedia({
  alt,
  audioUrl,
  autoPlay = false,
  mediaType,
  onOpen,
  url,
  position
}: {
  alt: string
  audioUrl: string | null
  autoPlay?: boolean
  mediaType: ChatMediaItem['type']
  onOpen?: (position?: VideoPosition) => void
  position?: VideoPosition
  url: string
}) {
  const t = useStrings()
  const media = useResolvedMediaSrc({ type: mediaType, url })
  const voice = useResolvedMediaSrc({ type: 'audio', url: audioUrl ?? '' })
  const audioRef = useRef<HTMLAudioElement>(null)
  const active = usePanelActivity()

  useEffect(() => {
    if (!active) {
      audioRef.current?.pause()
    }
  }, [active])

  if (media.status !== 'ready') {
    const status = <MediaStatus media={media} />

    return mediaType === 'image' && media.status === 'loading' ? (
      <div className={cn(thumbnailHeight, 'grid items-center')}>{status}</div>
    ) : (
      status
    )
  }

  if (mediaType === 'audio') {
    return <audio className="max-w-full" controls onError={media.onError} ref={audioRef} src={media.src} />
  }

  function syncAudio(video: HTMLVideoElement) {
    const audio = audioRef.current

    if (!audio) {
      return
    }

    audio.currentTime = video.currentTime

    if (!video.paused && !video.ended && audio.paused) {
      void audio.play().catch(error => {
        if (audio !== audioRef.current || (error?.name === 'AbortError' && video.paused)) {
          return
        }

        log.warn('media', 'Separate audio playback failed', error)
        video.pause()
        voice.onError()
      })
    }
  }

  const image = (
    <img
      alt={alt}
      className="block h-full max-h-56 max-w-full rounded-lg object-contain"
      onError={media.onError}
      src={media.src}
    />
  )

  return (
    <div className="max-w-full">
      {mediaType === 'video' ? (
        audioUrl && voice.status === 'loading' ? null : (
          <VideoSurface
            autoPlay={autoPlay}
            className={
              autoPlay
                ? audioUrl
                  ? 'max-h-[calc(100cqh-10rem)] max-w-full'
                  : 'max-h-[calc(100cqh-6rem)] max-w-full'
                : 'max-h-[70vh] max-w-full rounded-lg'
            }
            controlsBelow={autoPlay}
            frameClassName="max-w-full overflow-hidden rounded-lg"
            muted={Boolean(voice.src) || (!audioUrl && position?.muted)}
            onEnded={() => {
              const audio = audioRef.current

              if (audio) {
                audio.pause()
                audio.currentTime = 0
              }
            }}
            onError={media.onError}
            onFullscreen={onOpen}
            onPause={() => audioRef.current?.pause()}
            onPlay={syncAudio}
            onSeeked={syncAudio}
            position={position}
            showMute={!voice.src}
            src={media.src}
          />
        )
      ) : onOpen ? (
        <button
          aria-label={t.ui.lightbox.zoomIn}
          className={cn(
            thumbnailHeight,
            'block max-w-full cursor-zoom-in overflow-hidden rounded-lg border border-line-standard bg-fill-trough p-0 transition hover:border-line-strong'
          )}
          onClick={() => {
            audioRef.current?.pause()
            onOpen()
          }}
          type="button"
        >
          {image}
        </button>
      ) : (
        image
      )}
      {audioUrl &&
        (voice.src ? (
          <audio className="w-full" controls onError={voice.onError} ref={audioRef} src={voice.src} />
        ) : (
          <MediaStatus media={voice} />
        ))}
    </div>
  )
}
