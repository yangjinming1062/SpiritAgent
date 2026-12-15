import { useStore } from '@nanostores/react'
import type React from 'react'
import { useLayoutEffect, useRef, useState } from 'react'

import { probeInteractiveRegions } from '@/shared/lib/interactive-regions'
import { log } from '@/shared/lib/log'
import { acquireStageVideo } from '@/shared/lib/media-cache'
import { createStageVideoLayer } from '@/shared/lib/stage-video-layer'
import { $auth } from '@/shared/store/auth'
import { $presentation } from '@/shared/store/presentation'
import { isCompanionStageVisible } from '@/shared/store/surfaces'

import { $spriteContentRect, $spriteFootAnchor, $spriteHeadRect } from '../spatial'
import { observeCharacterStageVisibility } from '../stage-visibility'
import { $windowActorMedia, $windowActorPlayback, type WindowActorMedia } from '../window-media'

import { bindSpriteMediaHitTest, createVideoHitTest } from './media-hit-test'
import { OutfitStage } from './outfit-stage'

export function CharacterStage(): React.JSX.Element {
  const media = useStore($windowActorMedia)
  const auth = useStore($auth)
  const owner = auth.kind === 'authenticated' ? auth.snapshot.sessionId : null
  const root = useRef<HTMLDivElement>(null)
  const first = useRef<HTMLVideoElement>(null)
  const second = useRef<HTMLVideoElement>(null)
  const transition = useRef<HTMLCanvasElement>(null)
  const layer = useRef<ReturnType<typeof createStageVideoLayer<WindowActorMedia>> | null>(null)
  const [displayed, setDisplayed] = useState<{ media: WindowActorMedia; video: HTMLVideoElement } | null>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const shown = displayed?.media.owner === owner ? displayed : null

  useLayoutEffect(() => {
    if (!first.current || !second.current || !transition.current) {
      return
    }

    const report = (
      value: WindowActorMedia,
      status: 'started' | 'finished' | 'failed' | 'interrupted',
      error?: string
    ): void => {
      if ($windowActorMedia.get()?.key === value.key && $windowActorMedia.get()?.owner === value.owner) {
        $windowActorPlayback.set({ key: value.key, status, error })
      }
    }

    const player = createStageVideoLayer<WindowActorMedia>([first.current, second.current], {
      transitionFrame: transition.current,
      transparent: true,
      presented: (source, video) => setDisplayed(source && video ? { media: source.value, video } : null),
      started: source => report(source.value, 'started'),
      ended: source => report(source.value, 'finished'),
      interrupted: source => report(source.value, 'interrupted'),
      failed: (source, error) => {
        log.warn('character-stage', 'Actor playback failed', error)
        report(source.value, 'failed', error)
      },
      frame: () => probeInteractiveRegions(0)
    })

    layer.current = player

    const stopVisibility = observeCharacterStageVisibility(() => {
      player.setPaused(!isCompanionStageVisible() || $presentation.get().fullscreen)
    })

    return () => {
      stopVisibility()
      player.dispose()
      layer.current = null
    }
  }, [owner])

  useLayoutEffect(() => {
    const wanted = media?.owner === owner ? media : null
    const identity = wanted?.key.split(':')
    layer.current?.set(
      wanted
        ? {
            key: wanted.key,
            mediaKey: identity?.slice(0, 2).join(':'),
            loop: wanted.loop,
            natural: wanted.loop && (identity?.length === 2 || wanted.localPlayId?.startsWith('render:ambient:')),
            holdLastFrame: wanted.localPlayId?.startsWith('render:wake:'),
            value: wanted,
            load: () => acquireStageVideo(wanted.url)
          }
        : null,
      wanted?.baseKey
    )
  }, [media, owner])

  useLayoutEffect(() => {
    const element = root.current

    if (!element) {
      return
    }

    const measure = (): void => setSize({ width: element.clientWidth, height: element.clientHeight })
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    measure()

    return () => observer.disconnect()
  }, [])

  useLayoutEffect(() => {
    if (!shown || size.width <= 0 || size.height <= 0) {
      return
    }

    const { video, media: value } = shown
    const width = video.videoWidth
    const height = video.videoHeight

    if (!width || !height) {
      return
    }

    const [left, top, right, bottom] = value.body?.body_bounds ?? [0, 0, width, height]
    const [safeLeft, safeTop, safeRight, safeBottom] = value.layout.safe_area
    const safeWidth = size.width * Math.max(0, safeRight - safeLeft)
    const safeHeight = size.height * Math.max(0, safeBottom - safeTop)
    const [positionX, positionY] = value.layout.actor_position

    const fit = value.layout.fit === 'cover' ? Math.max : Math.min
    const scale = fit(safeWidth / width, safeHeight / height)
    const offsetX = size.width * safeLeft + (safeWidth - width * scale) * positionX
    const offsetY = size.height * safeTop + (safeHeight - height * scale) * positionY

    for (const element of [first.current, second.current]) {
      if (element) {
        Object.assign(element.style, {
          left: `${offsetX}px`,
          top: `${offsetY}px`,
          width: `${width * scale}px`,
          height: `${height * scale}px`
        })
      }
    }

    const rect = {
      left: (offsetX + left * scale) / size.width,
      top: (offsetY + top * scale) / size.height,
      right: (offsetX + right * scale) / size.width,
      bottom: (offsetY + bottom * scale) / size.height
    }

    $spriteContentRect.set(rect)
    const head = value.body?.head_anchor
    const headY = head ? (offsetY + head[1] * scale) / size.height : rect.top + (rect.bottom - rect.top) * 0.09
    const headX = head ? (offsetX + head[0] * scale) / size.width : (rect.left + rect.right) / 2
    $spriteHeadRect.set({
      left: Math.max(rect.left, headX - (rect.right - rect.left) * 0.12),
      right: Math.min(rect.right, headX + (rect.right - rect.left) * 0.12),
      top: Math.max(rect.top, headY - (rect.bottom - rect.top) * 0.09),
      bottom: Math.min(rect.bottom, headY + (rect.bottom - rect.top) * 0.09)
    })
    const foot = value.body?.foot_anchor
    $spriteFootAnchor.set(
      foot ? { x: (offsetX + foot[0] * scale) / size.width, y: (offsetY + foot[1] * scale) / size.height } : null
    )
    const release = bindSpriteMediaHitTest(createVideoHitTest(video))

    return () => {
      release()
      $spriteContentRect.set(null)
      $spriteHeadRect.set(null)
      $spriteFootAnchor.set(null)
    }
  }, [shown, size])

  const videoStyle: React.CSSProperties = {
    position: 'absolute',
    inset: 0,
    width: '100%',
    height: '100%',
    objectFit: 'contain',
    opacity: 0,
    pointerEvents: 'none'
  }

  return (
    <div className="relative isolate h-full w-full overflow-hidden" ref={root}>
      <div className="absolute inset-0" style={{ visibility: shown ? 'hidden' : 'visible' }}>
        <OutfitStage active={!shown} size={size} />
      </div>
      <video muted playsInline preload="auto" ref={first} style={videoStyle} />
      <video muted playsInline preload="auto" ref={second} style={videoStyle} />
      <canvas aria-hidden="true" ref={transition} style={videoStyle} />
    </div>
  )
}
