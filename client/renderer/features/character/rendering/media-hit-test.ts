import { atom } from 'nanostores'
import { useCallback, useEffect, useRef } from 'react'

import { probeInteractiveRegions } from '@/shared/lib/interactive-regions'

/** 命中探测（舞台像素坐标）：返回 true 命中身体 / false 透明 / null 无数据。 */
export const $mediaHitTest = atom<((nx: number, ny: number) => boolean | null) | null>(null)

export function createVideoHitTest(video: HTMLVideoElement): (x: number, y: number) => boolean {
  const scale = Math.min(1, 256 / Math.max(video.videoWidth, video.videoHeight))
  const width = Math.max(1, Math.round(video.videoWidth * scale))
  const height = Math.max(1, Math.round(video.videoHeight * scale))
  const canvas = document.createElement('canvas')
  canvas.width = 1
  canvas.height = 1
  const context = canvas.getContext('2d', { willReadFrequently: true })

  if (!context) {
    return () => false
  }

  // 保留缩放后的采样位置，仅绘制指针像素。透明像素也必须覆盖上一帧。
  context.globalCompositeOperation = 'copy'

  return (x, y) => {
    const box = video.getBoundingClientRect()
    const nx = (x - box.left) / box.width
    const ny = (y - box.top) / box.height

    if (!(nx >= 0 && nx < 1 && ny >= 0 && ny < 1)) {
      return false
    }

    context.drawImage(video, -Math.floor(nx * width), -Math.floor(ny * height), width, height)

    return context.getImageData(0, 0, 1, 1).data[3] >= 16
  }
}

/** 媒体 alpha 遮罩命中：缺席（桌面蛋 / 加载空挡）回退整矩形，避免空白区挡住下层点击。异步遮罩落地后主动 probe，保证指针静止时也按最新遮罩重判（client/renderer/README.md「直接交互与命中」）。 */
export function useMediaPixelHitTest(windowId = 0): (x: number, y: number) => boolean {
  const hitMediaRef = useRef<((x: number, y: number) => boolean | null) | null>(null)

  useEffect(
    () =>
      $mediaHitTest.subscribe(fn => {
        hitMediaRef.current = fn
        probeInteractiveRegions(windowId)
      }),
    [windowId]
  )

  return useCallback((x: number, y: number): boolean => {
    const probeMedia = hitMediaRef.current

    if (probeMedia) {
      const result = probeMedia(x, y)

      if (result !== null) {
        return result
      }
    }

    return true
  }, [])
}
