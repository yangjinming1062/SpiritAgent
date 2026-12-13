import { useStore } from '@nanostores/react'
import { type PointerEvent, type ReactNode, useCallback, useEffect, useLayoutEffect, useRef } from 'react'

import { $companionSessionId, ensureCompanionSession, pushExternalAttachment } from '@/features/conversation'
import { captureAuthScope } from '@/shared/lib/authed-api'
import { holdWindowMouseCapture, useInteractiveRegion } from '@/shared/lib/interactive-regions'
import { resolveDroppedFiles, shellApi } from '@/shared/platform/desktop'
import { $auth } from '@/shared/store/auth'
import { $whisperOpen } from '@/shared/store/chat-visibility'
import { notifyError } from '@/shared/store/notifications'
import { $surfaceOpen, requestOpenSurface } from '@/shared/store/surfaces'
import { getStrings } from '@/shared/strings'

import { holdInteracting } from './companion-store'
import { hitSpriteMedia } from './rendering/media-hit-test'
import {
  $spatialLocomotion,
  $spatialPos,
  $spatialScale,
  $spriteContentRect,
  $spriteFootAnchor,
  $viewport,
  baseSpriteSize,
  cancelMovement,
  endDragAt,
  settlePosition,
  startDrag,
  updateDragPosition
} from './spatial'
import { FootGlow } from './sprite/foot-glow'
import { $spritePointerHeld, playSpriteGesture } from './sprite/gesture'
import { useSpriteBodyGesture } from './sprite/gesture-layer'
import { emitVfx, SpriteVfxOverlay } from './vfx'

interface SpriteStageProps {
  children: ReactNode
  onTap?: () => void
  onDoubleTap?: () => void
  onContextMenu?: (e: React.MouseEvent) => void
  hidden?: boolean
}

// 12px 是为了避免触控板微抖动被误判为拖拽、把双击吞掉。
const DRAG_THRESHOLD = 12
const DOUBLE_TAP_MS = 320
// 长按 ≥500ms 触发形变与粒子；拖拽一旦启动即取消等待，两条交互通道互斥。
const LONG_PRESS_MS = 500
// 投喂分流：纯图片/视频走轻语；混有其他文件时整批进入主对话。
const MEDIA_DROP_PATH_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif|mp4|mov|webm|m4v|avi|mkv)$/i

// 跨显示器后 pointer capture 会投递跨视口坐标，按此间隔探测主进程。
const DISPLAY_SWITCH_PROBE_MS = 200

export const SPRITE_REGION_ID = 'sprite-stage'

interface Drag {
  startX: number
  startY: number
  grabX: number
  grabY: number
  moved: boolean
  lastX: number
  lastY: number
  pointerId: number
  target: HTMLDivElement
  releaseCapture: () => void
  longPressed: boolean

  probeAt: number
  probing: boolean
}

// 多屏尺寸可能不同。按相对抓取点定位，缩放和换屏时仍抓住同一处。
function dragPosition(d: Drag) {
  const size = baseSpriteSize(window.innerHeight)
  const scale = $spatialScale.get()

  return {
    x: Math.round(d.lastX - d.grabX * size.width * scale),
    y: Math.round(d.lastY - d.grabY * size.height * scale)
  }
}

export function SpriteStage({
  children,
  onTap,
  onDoubleTap,
  onContextMenu,
  hidden = false
}: SpriteStageProps): React.JSX.Element {
  const mountRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)

  const dragRef = useRef<Drag | null>(null)
  const gestureGenerationRef = useRef(0)
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 单击延迟执行，给双击让路：避免双击首击误触发单击动作。
  const tapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const lastTapRef = useRef(0)
  const size = baseSpriteSize(useStore($viewport).height)
  useLayoutEffect(() => {
    const node = mountRef.current

    if (!node) {
      return
    }

    const apply = () => {
      const { x, y } = $spatialPos.get()
      node.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${$spatialScale.get()})`
    }

    apply()
    const position = $spatialPos.listen(apply)
    const scale = $spatialScale.listen(apply)

    return () => {
      position()
      scale()
    }
  }, [])
  const content = useStore($spriteContentRect)
  const foot = useStore($spriteFootAnchor)

  const dragRafRef = useRef<number | null>(null)

  const stageRect = useCallback(
    (el: HTMLElement): DOMRect | null => {
      if (hidden) {
        return null
      }

      const rect = el.getBoundingClientRect()

      return rect.width === 0 || rect.height === 0 ? null : rect
    },
    [hidden]
  )

  useInteractiveRegion(SPRITE_REGION_ID, mountRef, stageRect, hitSpriteMedia)
  useSpriteBodyGesture(bodyRef)

  const finishGesture = useCallback((cancelled: boolean) => {
    const drag = dragRef.current
    dragRef.current = null
    $spritePointerHeld.set(false)

    if (longPressTimerRef.current !== null) {
      clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }

    if (dragRafRef.current !== null) {
      cancelAnimationFrame(dragRafRef.current)
      dragRafRef.current = null
    }

    if (cancelled && tapTimerRef.current !== null) {
      clearTimeout(tapTimerRef.current)
      tapTimerRef.current = null
    }

    if (cancelled) {
      lastTapRef.current = 0
    }

    if (cancelled) {
      gestureGenerationRef.current++
    }

    if (!drag) {
      return null
    }

    if (drag.moved) {
      endDragAt(dragPosition(drag), cancelled)
    }

    // 先清空手势再释放 DOM 捕获，避免 lostpointercapture 重复提交。
    try {
      if (drag.target.hasPointerCapture(drag.pointerId)) {
        drag.target.releasePointerCapture(drag.pointerId)
      }
    } finally {
      drag.releaseCapture()
    }

    return drag
  }, [])

  useEffect(() => {
    const cancel = () => {
      finishGesture(true)
    }

    window.addEventListener('blur', cancel)

    return () => {
      window.removeEventListener('blur', cancel)
      finishGesture(true)
    }
  }, [finishGesture])

  useEffect(() => {
    if (hidden) {
      finishGesture(true)
    }
  }, [hidden, finishGesture])

  const probeDisplaySwitch = (drag: Drag) => {
    const now = performance.now()

    if (drag.probing || now - drag.probeAt < DISPLAY_SWITCH_PROBE_MS) {
      return
    }

    drag.probing = true
    drag.probeAt = now
    const generation = gestureGenerationRef.current
    void shellApi()
      .sprite.moveToCursorDisplay()
      .then(switched => {
        if (!switched || generation !== gestureGenerationRef.current) {
          return
        }

        const { from, to } = switched
        // 新视口可能先于 IPC 回包发出指针事件，只换算仍在旧视口的采样。
        const distance = (point: { x: number; y: number }) => Math.hypot(drag.lastX - point.x, drag.lastY - point.y)

        if (distance(to) <= distance(from)) {
          return
        }

        drag.lastX += to.x - from.x
        drag.lastY += to.y - from.y
        const next = dragPosition(drag)

        if (dragRef.current === drag) {
          updateDragPosition(next)
        } else if ($spatialLocomotion.get() === 'still' && !$surfaceOpen.get()) {
          settlePosition(next)
        }
      })
      .catch(error => console.warn('Sprite display switch failed', error))
      .finally(() => {
        drag.probing = false
      })
  }

  // 文件投喂：纯媒体进轻语，含非媒体文件时整批进入主对话。
  const handleDrop = async (fileList: FileList): Promise<void> => {
    const isCurrent = captureAuthScope()
    const auth = $auth.get()

    if (!fileList.length || !isCurrent || auth.kind !== 'authenticated') {
      return
    }

    const paths = await resolveDroppedFiles(fileList, auth.snapshot.sessionId)

    if (!isCurrent() || !mountRef.current) {
      return
    }

    // 接取反馈：下沉承接形变 + 爱心/音符粒子（本地机械反馈，不调用推理）。
    emitVfx('heart', { nx: 0.5, ny: 0.25, count: 3 })
    emitVfx('music_notes', { nx: 0.35, ny: 0.15, count: 3 })
    playSpriteGesture({ kind: 'catch' })
    holdInteracting(2000)

    if (paths.every(path => MEDIA_DROP_PATH_RE.test(path))) {
      pushExternalAttachment(paths)
      $whisperOpen.set(true)

      return
    }

    const sessionId = $companionSessionId.get() ?? (await ensureCompanionSession())

    if (!isCurrent() || !mountRef.current) {
      return
    }

    if (!sessionId) {
      throw new Error(getStrings().chat.nav.loadFailed)
    }

    await shellApi().chat.setPendingFeed(paths, auth.snapshot.sessionId, sessionId)

    if (isCurrent()) {
      await requestOpenSurface({ location: { page: 'chat' }, focus: { page: 'chat', sessionId } })
    }
  }

  const onPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    if (hidden || dragRef.current || !hitSpriteMedia(e.clientX, e.clientY)) {
      return
    }

    if (e.button !== 0) {
      return
    }

    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    const releaseCapture = holdWindowMouseCapture()
    gestureGenerationRef.current += 1
    const origin = $spatialPos.get()
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      grabX: (e.clientX - origin.x) / (size.width * $spatialScale.get()),
      grabY: (e.clientY - origin.y) / (size.height * $spatialScale.get()),
      probeAt: -Infinity,
      probing: false,
      moved: false,
      lastX: e.clientX,
      lastY: e.clientY,
      pointerId: e.pointerId,
      target: e.currentTarget,
      releaseCapture,
      longPressed: false
    }
    $spritePointerHeld.set(true)
    cancelMovement()

    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current)
    }

    longPressTimerRef.current = setTimeout(() => {
      longPressTimerRef.current = null
      const d = dragRef.current

      if (d && !d.moved) {
        d.longPressed = true
        // 长按形变 + 粒子，与拖拽释放的落地形变区分；属本地机械反馈，不调用推理。
        emitVfx('heart', { nx: 0.5, ny: 0.25, count: 2 })
        playSpriteGesture({ kind: 'squeeze' })
        holdInteracting(800)
      }
    }, LONG_PRESS_MS)
  }

  const onPointerMove = (e: PointerEvent<HTMLDivElement>): void => {
    if (hidden) {
      return
    }

    const d = dragRef.current

    if (!d || d.pointerId !== e.pointerId) {
      return
    }

    if ((e.buttons & 1) === 0) {
      finishGesture(true)

      return
    }

    const dx = e.clientX - d.startX
    const dy = e.clientY - d.startY

    if (!d.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD) {
      d.moved = true
      startDrag()
      lastTapRef.current = 0

      if (tapTimerRef.current !== null) {
        clearTimeout(tapTimerRef.current)
        tapTimerRef.current = null
      }

      if (longPressTimerRef.current) {
        clearTimeout(longPressTimerRef.current)
        longPressTimerRef.current = null
      }
    }

    if (d.moved) {
      d.lastX = e.clientX
      d.lastY = e.clientY

      if (e.clientX < 0 || e.clientX >= window.innerWidth || e.clientY < 0 || e.clientY >= window.innerHeight) {
        probeDisplaySwitch(d)
      }

      if (dragRafRef.current === null) {
        dragRafRef.current = requestAnimationFrame(() => {
          dragRafRef.current = null

          if (dragRef.current === d) {
            updateDragPosition(dragPosition(d))
          }
        })
      }
    }
  }

  const onPointerUp = (e: PointerEvent<HTMLDivElement>): void => {
    const active = dragRef.current

    if (!active || active.pointerId !== e.pointerId || e.button !== 0) {
      return
    }

    if (active.moved) {
      active.lastX = e.clientX
      active.lastY = e.clientY
    }

    const drag = finishGesture(hidden)

    if (!drag || hidden || drag.moved || drag.longPressed) {
      return
    }

    const now = Date.now()

    if (onDoubleTap && now - lastTapRef.current < DOUBLE_TAP_MS) {
      if (tapTimerRef.current !== null) {
        clearTimeout(tapTimerRef.current)
        tapTimerRef.current = null
      }

      lastTapRef.current = 0
      onDoubleTap()

      return
    }

    lastTapRef.current = now

    if (onDoubleTap) {
      if (tapTimerRef.current !== null) {
        clearTimeout(tapTimerRef.current)
      }

      tapTimerRef.current = setTimeout(() => {
        tapTimerRef.current = null
        onTap?.()
      }, DOUBLE_TAP_MS)

      return
    }

    onTap?.()
  }

  const onPointerInterrupted = (e: PointerEvent<HTMLDivElement>): void => {
    if (dragRef.current?.pointerId === e.pointerId) {
      finishGesture(true)
    }
  }

  // 手势形变以内容脚底中点为原点，透明留白不参与。
  const bodyOrigin = `${(foot?.x ?? ((content?.left ?? 0) + (content?.right ?? 1)) / 2) * 100}% ${(foot?.y ?? content?.bottom ?? 1) * 100}%`

  return (
    <div className="fixed inset-0" data-sprite-stage style={{ pointerEvents: 'none' }}>
      <div
        className="absolute transition-opacity duration-200"
        onContextMenu={e => {
          if (hidden) {
            return
          }

          e.preventDefault()
          onContextMenu?.(e)
        }}
        onDragOver={e => {
          e.preventDefault()
        }}
        onDrop={e => {
          e.preventDefault()

          void handleDrop(e.dataTransfer.files).catch(error => notifyError(error, getStrings().chat.filesHandoffFailed))
        }}
        onLostPointerCapture={onPointerInterrupted}
        onPointerCancel={onPointerInterrupted}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        ref={mountRef}
        style={{
          left: 0,
          top: 0,
          width: size.width,
          height: size.height,
          pointerEvents: hidden ? 'none' : 'auto',
          touchAction: 'none',
          visibility: hidden ? 'hidden' : 'visible',
          opacity: hidden ? 0 : 1,
          transformOrigin: 'top left',
          willChange: 'transform, opacity'
        }}
      >
        <FootGlow />
        <div className="absolute inset-0" ref={bodyRef} style={{ transformOrigin: bodyOrigin }}>
          {children}
        </div>
        <SpriteVfxOverlay />
      </div>
    </div>
  )
}
