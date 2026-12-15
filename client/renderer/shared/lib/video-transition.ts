export function frameDimensions(element: HTMLImageElement | HTMLVideoElement): [number, number] {
  return element instanceof HTMLVideoElement
    ? [element.videoWidth, element.videoHeight]
    : [element.naturalWidth, element.naturalHeight]
}

/** 只保留换片瞬间的可见画格，旧视频和它的资源租约仍按原时机释放。 */
export function createTransitionLayer(canvas: HTMLCanvasElement) {
  let fading: Animation | null = null
  let revealing: Animation | null = null

  function reset(): void {
    fading?.cancel()
    revealing?.cancel()
    fading = null
    revealing = null
    canvas.style.opacity = '0'
    canvas.style.mixBlendMode = ''
    canvas.width = canvas.height = 0
  }

  function capture(element: HTMLVideoElement | HTMLImageElement, filter = 'none'): void {
    reset()

    if (
      window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
      (element instanceof HTMLVideoElement
        ? element.readyState < HTMLMediaElement.HAVE_CURRENT_DATA
        : !element.complete)
    ) {
      return
    }

    const { left, top, width, height } = element.getBoundingClientRect()
    const [sourceWidth, sourceHeight] = frameDimensions(element)
    const context = canvas.getContext('2d')

    if (!context || !width || !height || !sourceWidth || !sourceHeight) {
      return
    }

    // 桌面是固定定位，窗口内舞台相对父层定位。快照沿用切换前的视频位置与裁切。
    const parent = canvas.offsetParent?.getBoundingClientRect()
    const fit = element.style.objectFit === 'cover' ? Math.max : Math.min
    const scale = fit(width / sourceWidth, height / sourceHeight)
    const density = Math.min(window.devicePixelRatio, 1 / scale)
    canvas.width = Math.ceil(width * density)
    canvas.height = Math.ceil(height * density)
    const drawWidth = sourceWidth * scale * density
    const drawHeight = sourceHeight * scale * density

    context.drawImage(element, (canvas.width - drawWidth) / 2, (canvas.height - drawHeight) / 2, drawWidth, drawHeight)
    Object.assign(canvas.style, {
      left: left - (parent?.left ?? 0) + 'px',
      top: top - (parent?.top ?? 0) + 'px',
      width: width + 'px',
      height: height + 'px',
      objectFit: 'fill',
      filter,
      opacity: '1'
    })
  }

  function fade(transparentVideo?: HTMLVideoElement): void {
    if (!canvas.width || fading) {
      return
    }

    const timing: KeyframeAnimationOptions = {
      duration: 180,
      easing: transparentVideo ? 'cubic-bezier(0.65, 0, 0.35, 1)' : 'ease',
      fill: 'forwards'
    }

    // 透明角色轮廓不重合。隔离层内按互补权重叠加，两侧的发丝逐渐交接，重叠处保持不透明。
    if (transparentVideo) {
      canvas.style.mixBlendMode = 'plus-lighter'
      revealing = transparentVideo.animate([{ opacity: 0 }, { opacity: 1 }], timing)
    }

    const animation = canvas.animate([{ opacity: 1 }, { opacity: 0 }], timing)
    fading = animation

    animation.onfinish = () => {
      if (fading === animation) {
        reset()
      }
    }
  }

  reset()

  return { capture, fade, reset }
}
