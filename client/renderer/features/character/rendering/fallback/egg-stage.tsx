import { useEffect, useLayoutEffect, useRef } from 'react'

import { useInteractiveRegion } from '@/shared/lib/interactive-regions'
import { useStrings } from '@/shared/strings'
import { clamp } from '@runtime'

import { bindSpriteMediaHitTest } from '../media-hit-test'

const CRACK_PATHS = [
  'M 160 70 L 148 95 L 155 115 L 140 135',
  'M 230 140 L 205 148 L 195 135 L 180 155',
  'M 90 210 L 115 200 L 125 215 L 145 195'
]

export type EggStageStatus = 'preparing' | 'failed' | 'unavailable'

export function EggStage({
  status,
  onStatusAction
}: {
  status: EggStageStatus
  onStatusAction: () => void
}): React.JSX.Element {
  const bodyRef = useRef<SVGPathElement>(null)
  const eyesRef = useRef<SVGGElement>(null)
  const statusRef = useRef<HTMLDivElement>(null)
  const dict = useStrings()
  const t = dict.companion.egg
  useInteractiveRegion('egg-status', statusRef, element =>
    element.checkVisibility({ visibilityProperty: true }) ? element.getBoundingClientRect() : null
  )
  useLayoutEffect(
    () =>
      bindSpriteMediaHitTest((x, y) => {
        const body = bodyRef.current
        const matrix = body?.getScreenCTM()

        return !!body && !!matrix && body.isPointInFill(new DOMPoint(x, y).matrixTransform(matrix.inverse()))
      }),
    []
  )

  useEffect(() => {
    const eyes = eyesRef.current
    const svg = eyes?.ownerSVGElement

    if (!eyes || !svg) {
      return
    }

    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')

    const move = (event: PointerEvent) => {
      const box = svg.getBoundingClientRect()

      if (!box.width || !box.height) {
        return
      }

      const x = clamp(((event.clientX - box.left) / box.width) * 2 - 1, -1, 1)
      const y = clamp(((event.clientY - box.top) / box.height) * 2 - 1, -1, 1)
      eyes.style.animation = 'none'
      eyes.style.transform = `translate3d(${x * 3.2}px,${y * 3.2}px,0)`
    }

    const reset = () => {
      eyes.style.transform = ''
      eyes.style.animation = ''
    }

    const update = () => {
      if (reduced.matches) {
        window.removeEventListener('pointermove', move)
        reset()
      } else {
        window.addEventListener('pointermove', move)
      }
    }

    update()
    reduced.addEventListener('change', update)
    document.documentElement.addEventListener('pointerleave', reset)

    return () => {
      reduced.removeEventListener('change', update)
      window.removeEventListener('pointermove', move)
      document.documentElement.removeEventListener('pointerleave', reset)
    }
  }, [])

  return (
    <div className="flex size-full select-none flex-col items-center justify-end gap-1 px-1 pb-1">
      <svg
        aria-label={t.ariaLabel}
        className="min-h-0 max-h-[280px] max-w-[280px] overflow-visible"
        height="100%"
        role="img"
        viewBox="0 0 320 320"
        width="100%"
      >
        <defs>
          <radialGradient cx="50%" cy="50%" id="egg-ambient-glow" r="50%">
            <stop offset="0%" stopColor="var(--color-egg-glow, #ffd166)" stopOpacity="0.45" />
            <stop offset="60%" stopColor="var(--color-egg-glow, #ffd166)" stopOpacity="0.15" />
            <stop offset="100%" stopColor="var(--color-egg-glow, #ffd166)" stopOpacity="0" />
          </radialGradient>

          <filter height="140%" id="crack-glow-filter" width="140%" x="-20%" y="-20%">
            <feGaussianBlur result="blur" stdDeviation="2" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>

        <ellipse className="animate-egg-pulse" cx="160" cy="170" fill="url(#egg-ambient-glow)" rx="125" ry="135" />

        <g className="animate-egg-breath">
          <path
            d="M 160 50 C 95 50 75 135 75 185 C 75 245 112 290 160 290 C 208 290 245 245 245 185 C 245 135 225 50 160 50 Z"
            fill="var(--color-egg-shell, #fff4d6)"
            ref={bodyRef}
            stroke="color-mix(in srgb, var(--color-foreground, #17171a) 12%, transparent)"
            strokeWidth="2"
          />

          <g className="egg-gaze" ref={eyesRef}>
            <ellipse cx={156} cy={155} fill="var(--color-egg-eye, #1a1a2e)" rx="6" ry="9" />
            <ellipse cx={184} cy={155} fill="var(--color-egg-eye, #1a1a2e)" rx="6" ry="9" />
            <circle cx={158} cy={152} fill="#fff" opacity="0.8" r="1.5" />
            <circle cx={186} cy={152} fill="#fff" opacity="0.8" r="1.5" />
          </g>

          <ellipse cx="170" cy="195" fill="var(--color-egg-mouth, #c89060)" opacity="0.85" rx="6" ry="3.5" />

          <ellipse cx="135" cy="180" fill="var(--color-egg-blush, #ff9999)" opacity="0.35" rx="9" ry="5" />
          <ellipse cx="205" cy="180" fill="var(--color-egg-blush, #ff9999)" opacity="0.35" rx="9" ry="5" />
        </g>

        <g filter="url(#crack-glow-filter)" opacity="0.55">
          {CRACK_PATHS.map((d, i) => (
            <path
              className="animate-crack-shimmer"
              d={d}
              fill="none"
              key={i}
              stroke="color-mix(in srgb, var(--color-foreground, #17171a) 55%, var(--color-egg-glow, #ffd166))"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="2"
              style={{ animationDelay: `${i * 0.6}s` }}
            />
          ))}
        </g>
      </svg>

      <div
        className="flex max-w-full shrink-0 flex-col items-center gap-1.5 rounded-2xl border border-line-standard bg-[var(--ui-overlay)] px-3 py-2 text-center shadow-md backdrop-blur-xl"
        onPointerDown={event => event.stopPropagation()}
        ref={statusRef}
      >
        <p className="text-xs leading-snug text-body" role="status">
          {t[status]}
        </p>
        {status !== 'preparing' && (
          <button
            className="min-h-7 rounded-full bg-accent px-4 py-1 text-xs font-medium text-on-accent hover:brightness-110"
            onClick={onStatusAction}
            type="button"
          >
            {status === 'unavailable' ? t.openVisuals : t.retry}
          </button>
        )}
      </div>
    </div>
  )
}
