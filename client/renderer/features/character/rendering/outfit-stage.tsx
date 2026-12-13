import { useStore } from '@nanostores/react'
import type React from 'react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import { RENDERER_TIMINGS } from '@/shared/constants'
import { useInteractiveRegion } from '@/shared/lib/interactive-regions'
import { log } from '@/shared/lib/log'
import { $auth } from '@/shared/store/auth'
import { requestOpenSurface } from '@/shared/store/surfaces'
import { useStrings } from '@/shared/strings'

import { $spriteContentRect, $spriteHeadRect } from '../spatial'
import { $stageOutfit, $stageOutfitPresented, $stageOutfitStatus, retryStageOutfit } from '../wardrobe/stage-source'

import { EggStage, type EggStageStatus } from './fallback/egg-stage'
import { ALPHA_FLOOR, bindSpriteMediaHitTest } from './media-hit-test'

interface Portrait {
  url: string
  owner: string
  width: number
  height: number
  mask: Uint8Array
  gridWidth: number
  gridHeight: number
  bounds: [number, number, number, number]
}

function readPortrait(image: HTMLImageElement, url: string, owner: string): Portrait {
  const canvas = document.createElement('canvas')
  const ratio = Math.min(1, 512 / Math.max(image.naturalWidth, image.naturalHeight))
  canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio))
  canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio))
  const context = canvas.getContext('2d', { willReadFrequently: true })

  if (!context) {
    throw new Error('Portrait canvas unavailable')
  }

  const { width, height } = canvas
  context.drawImage(image, 0, 0, width, height)
  const pixels = context.getImageData(0, 0, width, height).data
  canvas.width = canvas.height = 0
  const mask = new Uint8Array(Math.ceil((width * height) / 8))

  let left = width,
    top = height,
    right = 0,
    bottom = 0

  // 显示仍使用原图，命中只需要每个采样点的透明阈值结果。
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i++) {
      if (pixels[i * 4 + 3] < ALPHA_FLOOR) {
        continue
      }

      mask[i >> 3] |= 1 << (i & 7)
      left = Math.min(left, x)
      right = Math.max(right, x + 1)
      top = Math.min(top, y)
      bottom = y + 1
    }
  }

  if (right <= left || bottom <= top) {
    throw new Error('Portrait is empty')
  }

  return {
    url,
    owner,
    width: image.naturalWidth,
    height: image.naturalHeight,
    mask,
    gridWidth: width,
    gridHeight: height,
    bounds: [left / width, top / height, right / width, bottom / height]
  }
}

export function OutfitStage({
  active,
  size
}: {
  active: boolean
  size: { width: number; height: number }
}): React.JSX.Element {
  const outfit = useStore($stageOutfit)
  const sourceStatus = useStore($stageOutfitStatus)
  const auth = useStore($auth)
  const owner = auth.kind === 'authenticated' ? auth.snapshot.accountId : null
  const url = outfit?.url ?? null
  const [portrait, setPortrait] = useState<Portrait | null>(null)
  const [decodeFailed, setDecodeFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const imageRef = useRef<HTMLImageElement>(null)
  const retryRef = useRef<HTMLButtonElement>(null)
  useInteractiveRegion('outfit-load-retry', retryRef)
  const strings = useStrings()
  // 新图地址解析或解码期间保留旧画面，只在确实没有当前穿着时才回到蛋形。
  const shown = outfit && portrait?.owner === owner ? portrait : null
  // 当前影像取不到冻结造型地址（解析或解码失败）同样需要用户可见的重新加载入口。
  const loadFailed = decodeFailed || sourceStatus === 'error'

  useLayoutEffect(() => {
    const image = imageRef.current

    if (!active || !image || !outfit || shown?.url !== outfit.url) {
      return
    }

    let frame = 0

    const ready = () => {
      if (!image.naturalWidth) {
        return
      }

      frame = requestAnimationFrame(() => $stageOutfitPresented.set(outfit.path))
    }

    if (image.complete) {
      ready()
    } else {
      image.addEventListener('load', ready, { once: true })
    }

    return () => {
      image.removeEventListener('load', ready)
      cancelAnimationFrame(frame)

      if ($stageOutfitPresented.get() === outfit.path) {
        $stageOutfitPresented.set(null)
      }
    }
  }, [active, shown, outfit])

  const egg: EggStageStatus | null = shown
    ? null
    : loadFailed
      ? 'failed'
      : url
        ? 'preparing'
        : sourceStatus === 'missing'
          ? 'unavailable'
          : 'preparing'

  useEffect(() => {
    let current = true

    setDecodeFailed(false)

    if (!owner || !url) {
      setPortrait(null)

      return
    }

    const image = new Image()

    const timeout = window.setTimeout(() => {
      if (current) {
        current = false
        setDecodeFailed(true)
      }
    }, RENDERER_TIMINGS.stageMediaTimeoutMs)

    image.src = url
    void image
      .decode()
      .then(() => {
        if (!current) {
          return
        }

        setPortrait(readPortrait(image, url, owner))
      })
      .catch(error => {
        if (current) {
          setDecodeFailed(true)
          log.warn('outfit-stage', 'Portrait load failed', error)
        }
      })
      .finally(() => window.clearTimeout(timeout))

    return () => {
      current = false
      window.clearTimeout(timeout)
    }
  }, [owner, url, retry])

  useLayoutEffect(() => {
    if (!shown || !active || !size.width || !size.height) {
      return
    }

    const fit = Math.min(size.width / shown.width, size.height / shown.height)
    const width = (shown.width * fit) / size.width
    const height = (shown.height * fit) / size.height

    const dx = (1 - width) / 2,
      dy = (1 - height) / 2

    const [left, top, right, bottom] = shown.bounds

    const content = {
      left: dx + left * width,
      top: dy + top * height,
      right: dx + right * width,
      bottom: dy + bottom * height
    }

    $spriteContentRect.set(content)
    $spriteHeadRect.set({ ...content, bottom: content.top + (content.bottom - content.top) * 0.15 })

    const release = bindSpriteMediaHitTest((x, y) => {
      const rect = imageRef.current?.getBoundingClientRect()

      if (!rect || !rect.width || !rect.height) {
        return false
      }

      const nx = ((x - rect.left) / rect.width - dx) / width
      const ny = ((y - rect.top) / rect.height - dy) / height

      if (!(nx >= 0 && nx < 1 && ny >= 0 && ny < 1)) {
        return false
      }

      const i = Math.floor(ny * shown.gridHeight) * shown.gridWidth + Math.floor(nx * shown.gridWidth)

      return !!(shown.mask[i >> 3] & (1 << (i & 7)))
    })

    return () => {
      release()
      $spriteContentRect.set(null)
      $spriteHeadRect.set(null)
    }
  }, [shown, active, size])

  const reload = (): void => {
    setRetry(value => value + 1)
    retryStageOutfit()
  }

  return (
    <>
      {shown && (
        <img
          alt={outfit?.name ?? ''}
          className="absolute inset-0 size-full object-contain"
          draggable={false}
          ref={imageRef}
          src={shown.url}
        />
      )}
      {active && egg && (
        <EggStage
          onStatusAction={() => {
            if (egg === 'unavailable') {
              void requestOpenSurface({
                location: { page: 'creation', section: 'visuals' },
                focus: { page: 'creation' }
              })

              return
            }

            reload()
          }}
          status={egg}
        />
      )}
      {active && shown && loadFailed && (
        <button
          className="absolute bottom-1 left-1 rounded-lg bg-surface-card/90 px-2 py-1 text-xs text-muted"
          onClick={reload}
          onPointerDown={event => event.stopPropagation()}
          ref={retryRef}
          type="button"
        >
          {strings.companion.egg.failed} · {strings.common.retry}
        </button>
      )}
    </>
  )
}
