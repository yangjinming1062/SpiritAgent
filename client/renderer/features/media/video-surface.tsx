import { IconMaximize, IconPlayerPause, IconPlayerPlay, IconVolume, IconVolumeOff } from '@tabler/icons-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

import { usePanelActivity } from '@/shared/context/panel-activity'
import { log } from '@/shared/lib/log'
import { cn } from '@/shared/lib/utils'
import { useStrings } from '@/shared/strings'

import styles from './video-surface.module.css'

function clock(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0

  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

export interface VideoPosition {
  time: number
  muted: boolean
  restore: (time: number, muted: boolean) => void
}

interface VideoProps {
  autoPlay?: boolean
  controlsBelow?: boolean
  className?: string
  frameClassName?: string
  muted?: boolean
  onEnded?: () => void
  onError?: () => void
  onFullscreen?: (position: VideoPosition) => void
  onPause?: () => void
  onPlay?: (video: HTMLVideoElement) => void
  onSeeked?: (video: HTMLVideoElement) => void
  poster?: string
  showMute?: boolean
  src?: string
  position?: VideoPosition
}

export function VideoSurface(props: VideoProps) {
  return <Player key={props.src} {...props} />
}

function Player({
  autoPlay,
  controlsBelow,
  className,
  frameClassName,
  muted: initialMute = false,
  onEnded,
  onError,
  onFullscreen,
  onPause,
  onPlay,
  onSeeked,
  poster,
  showMute = true,
  src,
  position
}: VideoProps) {
  const dict = useStrings()
  const t = dict.ui.player
  const active = usePanelActivity()
  const videoRef = useRef<HTMLVideoElement>(null)
  const autoStarted = useRef(false)
  const attempt = useRef(0)
  const [muted, setMuted] = useState(initialMute)
  const [playing, setPlaying] = useState(false)
  const [current, setCurrent] = useState(0)
  const [duration, setDuration] = useState(0)
  const [error, setError] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const label = playing ? t.pause : t.play
  const time = `${clock(current)} / ${clock(duration)}`

  useEffect(() => setMuted(initialMute), [initialMute])

  useLayoutEffect(() => {
    const video = videoRef.current

    return () => {
      if (video && position && video.readyState >= 1 && !video.error) {
        position.restore(video.currentTime, video.muted)
      }
    }
  }, [position])

  const play = useCallback((video: HTMLVideoElement) => {
    const token = ++attempt.current
    setError(false)
    void video.play().catch(reason => {
      if (attempt.current !== token || videoRef.current !== video || (reason?.name === 'AbortError' && video.paused)) {
        return
      }

      log.warn('video', 'Playback failed', reason)
      setPlaying(false)
      setWaiting(false)
      setError(true)
    })
  }, [])

  useEffect(() => {
    const video = videoRef.current

    if (!video) {
      return
    }

    if (!active) {
      video.pause()
    } else if (autoPlay && src && !autoStarted.current) {
      autoStarted.current = true
      play(video)
    }
  }, [active, autoPlay, src, play])

  function toggle(): void {
    const video = videoRef.current

    if (!video || !active) {
      return
    }

    if (video.paused) {
      play(video)
    } else {
      video.pause()
    }
  }

  function seek(seconds: number) {
    if (!videoRef.current || !Number.isFinite(seconds)) {
      return
    }

    const value = Math.max(0, Math.min(duration, seconds))
    videoRef.current.currentTime = value
    setCurrent(value)
  }

  function expand(): void {
    const video = videoRef.current

    if (!video || !onFullscreen) {
      return
    }

    video.pause()
    onFullscreen({
      time: video.currentTime,
      muted: video.muted,
      restore(time, muted) {
        if (videoRef.current === video && video.isConnected && video.paused) {
          video.currentTime = time
          setCurrent(time)
          setMuted(muted)
        }
      }
    })
  }

  const syncDuration = (video: HTMLVideoElement) => setDuration(Number.isFinite(video.duration) ? video.duration : 0)

  return (
    <span className={cn('relative inline-block max-w-full align-middle', frameClassName)}>
      <video
        className={cn('block cursor-pointer bg-black', className)}
        muted={muted}
        onCanPlay={() => setWaiting(false)}
        onClick={toggle}
        onDoubleClick={onFullscreen ? expand : undefined}
        onDurationChange={event => syncDuration(event.currentTarget)}
        onEnded={onEnded}
        onError={() => {
          setError(true)
          setPlaying(false)
          setWaiting(false)
          onError?.()
        }}
        onLoadedMetadata={event => {
          const video = event.currentTarget
          syncDuration(video)

          if (position && position.time > 0 && position.time < video.duration) {
            video.currentTime = position.time
          }
        }}
        onPause={() => {
          setPlaying(false)
          setWaiting(false)
          onPause?.()
        }}
        onPlay={event => {
          if (!active) {
            event.currentTarget.pause()

            return
          }

          setPlaying(true)
          onPlay?.(event.currentTarget)
        }}
        onPlaying={() => {
          setWaiting(false)
          setError(false)
        }}
        onSeeked={event => onSeeked?.(event.currentTarget)}
        onTimeUpdate={event => setCurrent(event.currentTarget.currentTime)}
        onWaiting={() => setWaiting(true)}
        playsInline
        poster={poster}
        preload="metadata"
        ref={videoRef}
        src={src}
      />
      {(error || waiting) && (
        <span
          className="pointer-events-none absolute inset-x-1 top-1/2 mx-auto w-fit -translate-y-1/2 rounded-lg bg-black/75 px-2 py-1 text-center text-xs text-white"
          role={error ? 'alert' : 'status'}
        >
          {error ? t.playFailed : dict.common.loading}
        </span>
      )}
      <span className={styles.controls} data-below={controlsBelow || undefined}>
        <button aria-label={label} onClick={toggle} title={label} type="button">
          {playing ? <IconPlayerPause size={16} /> : <IconPlayerPlay size={16} />}
        </button>
        <time className="shrink-0">{time}</time>
        <input
          aria-label={t.progress}
          aria-valuetext={time}
          disabled={!duration}
          max={duration}
          min={0}
          onChange={event => seek(event.currentTarget.valueAsNumber)}
          onKeyDown={event => {
            if (event.altKey || event.ctrlKey || event.metaKey) {
              return
            }

            switch (event.key) {
              case 'ArrowLeft':
                seek(current - 5)

                break

              case 'ArrowRight':
                seek(current + 5)

                break

              case ' ':
                toggle()

                break

              default:
                return
            }

            event.preventDefault()
            event.stopPropagation()
          }}
          step={0.01}
          type="range"
          value={Math.min(current, duration)}
        />
        {showMute && (
          <button
            aria-label={muted ? t.unmute : t.mute}
            onClick={() => setMuted(value => !value)}
            title={muted ? t.unmute : t.mute}
            type="button"
          >
            {muted ? <IconVolumeOff size={16} /> : <IconVolume size={16} />}
          </button>
        )}
        {onFullscreen && (
          <button aria-label={t.fullscreen} onClick={expand} title={t.fullscreen} type="button">
            <IconMaximize size={16} />
          </button>
        )}
      </span>
    </span>
  )
}
