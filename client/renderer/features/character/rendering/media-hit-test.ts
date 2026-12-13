import { probeInteractiveRegions } from '@/shared/lib/interactive-regions'
import { log } from '@/shared/lib/log'

export const ALPHA_FLOOR = 16
type HitTest = (x: number, y: number) => boolean
let hit: HitTest | null = null

export function hitSpriteMedia(x: number, y: number): boolean {
  return hit?.(x, y) ?? false
}

export function bindSpriteMediaHitTest(test: HitTest): () => void {
  hit = test
  probeInteractiveRegions(0)

  return () => {
    if (hit === test) {
      hit = null
      probeInteractiveRegions(0)
    }
  }
}

export function createVideoHitTest(video: HTMLVideoElement): HitTest {
  const scale = Math.min(1, 256 / Math.max(video.videoWidth, video.videoHeight))
  const width = Math.max(1, Math.round(video.videoWidth * scale))
  const height = Math.max(1, Math.round(video.videoHeight * scale))
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1
  const context = canvas.getContext('2d', { willReadFrequently: true })

  if (!context) {
    return () => false
  }

  context.globalCompositeOperation = 'copy'

  let lastTime = -1,
    lastPixel = -1,
    opaque = false,
    reported = false

  return (x, y) => {
    const box = video.getBoundingClientRect()
    const px = Math.floor(((x - box.left) * width) / box.width)
    const py = Math.floor(((y - box.top) * height) / box.height)

    if (!(px >= 0 && px < width && py >= 0 && py < height) || video.readyState < 2) {
      return false
    }

    const pixel = py * width + px
    const time = video.currentTime

    if (time === lastTime && pixel === lastPixel && !video.seeking) {
      return opaque
    }

    try {
      context.drawImage(video, -px, -py, width, height)
      opaque = context.getImageData(0, 0, 1, 1).data[3] >= ALPHA_FLOOR
      lastTime = video.seeking ? -1 : time
      lastPixel = pixel

      return opaque
    } catch (error) {
      if (!reported) {
        log.warn('character-stage', 'Actor hit test failed', error)
        reported = true
      }

      return false
    }
  }
}
