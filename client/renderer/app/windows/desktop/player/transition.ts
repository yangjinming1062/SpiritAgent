import type { DesktopBackgroundTarget } from '@ipc/contracts'

export function createTransitionLayer(
  canvas: HTMLCanvasElement,
  filterFor: (media: DesktopBackgroundTarget | null) => string
) {
  let fading: Animation | null = null

  function reset(): void {
    fading?.cancel()
    fading = null
    canvas.style.opacity = '0'
    canvas.width = canvas.height = 0
  }

  function capture(element: HTMLVideoElement, media: DesktopBackgroundTarget | null): void {
    reset()

    if (
      window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
      element.readyState < HTMLMediaElement.HAVE_CURRENT_DATA
    ) {
      return
    }

    const { left, top, width, height } = element.getBoundingClientRect()
    const { videoWidth, videoHeight } = element
    const context = canvas.getContext('2d')

    if (!context || !width || !height || !videoWidth || !videoHeight) {
      return
    }

    // 过渡帧沿用视频的安全区和裁切。像素密度不超过屏幕和片源中较低的一方。
    const fit = element.style.objectFit === 'cover' ? Math.max : Math.min
    const scale = fit(width / videoWidth, height / videoHeight)
    const density = Math.min(window.devicePixelRatio, 1 / scale)
    canvas.width = Math.ceil(width * density)
    canvas.height = Math.ceil(height * density)
    const drawWidth = videoWidth * scale * density
    const drawHeight = videoHeight * scale * density

    context.drawImage(element, (canvas.width - drawWidth) / 2, (canvas.height - drawHeight) / 2, drawWidth, drawHeight)
    Object.assign(canvas.style, {
      left: left + 'px',
      top: top + 'px',
      width: width + 'px',
      height: height + 'px',
      objectFit: 'fill',
      filter: filterFor(media),
      opacity: '1'
    })
  }

  function fade(): void {
    if (!canvas.width || fading) {
      return
    }

    fading = canvas.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 180, easing: 'ease', fill: 'forwards' })
    fading.onfinish = reset
  }

  reset()

  return { capture, fade, reset }
}
