import { useStore } from '@nanostores/react'
import { useLayoutEffect, useRef, useState } from 'react'

import { openSessionSurface } from '@/app/workflows/session-delivery'
import {
  $effectiveTier,
  $spatialPos,
  $spatialScale,
  $spriteContentRect,
  $spriteHeadRect,
  $viewport,
  computeOverlayAnchorBesideSprite
} from '@/features/character'
import { $proactiveBubble, pendingMessages, setProactiveBubble } from '@/features/conversation'
import { useInteractiveRegion } from '@/shared/lib/interactive-regions'
import { cn } from '@/shared/lib/utils'
import { $chatVisible, $whisperOpen } from '@/shared/store/chat-visibility'
import { $surfaceScreenLocked } from '@/shared/store/surfaces'

// 仅在桌面提示未读；可见期间订阅轮廓与空间状态，点击按所属会话进入对话。
const BUBBLE_GAP = 8
const BUBBLE_MAX_W = 256
const BUBBLE_VERTICAL_RATIO = 0.1

export function ProactiveBubble(): React.JSX.Element | null {
  const transient = useStore($proactiveBubble)
  const pending = useStore(pendingMessages.$atom)
  const tier = useStore($effectiveTier)
  const locked = useStore($surfaceScreenLocked)
  const state = transient ?? pending.findLast(item => !item.silent)
  const chatVisible = useStore($chatVisible)

  if (!state?.text || chatVisible || tier === 'still' || locked) {
    return null
  }

  return <ProactiveBubbleView sessionId={state.sessionId} text={state.text} />
}

function ProactiveBubbleView({ text, sessionId }: { text: string; sessionId?: string }): React.JSX.Element {
  const pos = useStore($spatialPos)
  const scale = useStore($spatialScale)
  const viewport = useStore($viewport)
  const contentRect = useStore($spriteContentRect)
  const headRect = useStore($spriteHeadRect)
  const bubbleRef = useRef<HTMLButtonElement>(null)
  const [size, setSize] = useState({ width: BUBBLE_MAX_W, height: 0 })

  useInteractiveRegion('proactive-bubble', bubbleRef)

  useLayoutEffect(() => {
    const element = bubbleRef.current

    if (!element) {
      return
    }

    const measure = (): void => {
      const { width, height } = element.getBoundingClientRect()
      setSize(previous => (previous.width === width && previous.height === height ? previous : { width, height }))
    }

    const observer = new ResizeObserver(measure)
    observer.observe(element)
    measure()

    return () => observer.disconnect()
  }, [])

  const { left, top, side } = computeOverlayAnchorBesideSprite({
    pos,
    scale,
    anchorRect: headRect ?? contentRect,
    gap: BUBBLE_GAP,
    overlayW: size.width,
    overlayH: size.height,
    vw: viewport.width,
    vh: viewport.height,
    verticalRatio: BUBBLE_VERTICAL_RATIO
  })

  async function handleClick({ currentTarget }: React.MouseEvent<HTMLButtonElement>) {
    const bubble = $proactiveBubble.get()
    currentTarget.disabled = true

    try {
      if (sessionId) {
        if (!(await openSessionSurface(sessionId))) {
          return
        }
      } else {
        $whisperOpen.set(true)
      }

      if ($proactiveBubble.get() === bubble) {
        setProactiveBubble(null)
      }
    } finally {
      currentTarget.disabled = false
    }
  }

  return (
    <button
      className="proactive-bubble fixed z-30 w-max cursor-pointer rounded-2xl text-left select-none disabled:cursor-progress"
      onClick={handleClick}
      ref={bubbleRef}
      style={{ left, top, maxWidth: Math.min(BUBBLE_MAX_W, viewport.width) }}
      type="button"
    >
      <span
        className={cn(
          'block max-h-[min(12rem,calc(100vh-1rem))] overflow-y-auto rounded-2xl [overflow-wrap:anywhere]',
          side === 'right' ? 'rounded-tl-sm' : 'rounded-tr-sm',
          'border border-line-standard bg-surface-card px-3.5 py-2 text-sm leading-relaxed break-words text-strong shadow-xl backdrop-blur-glass transition hover:bg-fill-hover'
        )}
      >
        {text}
      </span>
    </button>
  )
}
