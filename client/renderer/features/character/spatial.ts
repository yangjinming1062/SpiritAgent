import { atom } from 'nanostores'

import { log } from '@/shared/lib/log'
import { persistString, registerStorageClearHandler, storedString } from '@/shared/lib/storage'
import { shellApi } from '@/shared/platform/desktop'
import { notify } from '@/shared/store/notifications'
import { $presentation } from '@/shared/store/presentation'
import { $spriteStageShown, $surfaceOpen, $surfaceScreenLocked, $surfaceSpriteVisible } from '@/shared/store/surfaces'
import { getStrings } from '@/shared/strings'
import { type DesktopSpriteScalePayload, SPRITE_SCALE_LIMITS } from '@ipc/contracts'
import { clamp } from '@runtime'

import { $effectiveTier, $spriteState, holdInteracting } from './companion-store'
import {
  baseSpriteSize,
  clampPositionToViewport,
  computeHomePosition,
  perchToEdge,
  spriteContentBox
} from './spatial/geometry'
import type { Locomotion, Position, SpriteRect, ViewportSize } from './spatial/types'
import { clearSpriteGesture, playSpriteGesture } from './sprite/gesture'

export { baseSpriteSize, computeOverlayAnchorBesideSprite } from './spatial/geometry'
export type { Locomotion, SpriteRect } from './spatial/types'

const SCALE_KEY = 'da.companion.defaultScale'
const { min, max } = SPRITE_SCALE_LIMITS
const fullRect = { left: 0, top: 0, right: 1, bottom: 1 }
const storedScale = Number(storedString(SCALE_KEY))

export const $viewport = atom<ViewportSize>({ width: window.innerWidth, height: window.innerHeight })
export const $spriteContentRect = atom<SpriteRect | null>(null)
export const $spriteHeadRect = atom<SpriteRect | null>(null)
export const $spriteFootAnchor = atom<Position | null>(null)
export const $defaultScale = atom(storedScale >= min && storedScale <= max ? storedScale : 1)
export const $spatialScale = atom(fittedScale())
export const $spatialLocomotion = atom<Locomotion>('still')
const $homePosition = atom(computeHomePosition($viewport.get(), fullRect, $spatialScale.get()))
export const $spatialPos = atom($homePosition.get())

let saved: Position | null = null
let positionVersion = 0
let stopStroll: (() => void) | undefined
let stopScale: (() => void) | undefined

function contentBounds() {
  return $spriteContentRect.get() ?? fullRect
}

const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

function fittedScale() {
  const viewport = $viewport.get()
  const { left, top, right, bottom } = spriteContentBox(viewport, contentBounds(), 1)

  return Math.min($defaultScale.get(), viewport.width / (right - left), viewport.height / (bottom - top))
}

function safePosition(position: Position): Position {
  return clampPositionToViewport(position, $viewport.get(), contentBounds(), $spatialScale.get())
}

function layout() {
  const home = saved ? safePosition(saved) : computeHomePosition($viewport.get(), contentBounds(), $spatialScale.get())
  $homePosition.set(home)

  if ($spatialLocomotion.get() === 'still') {
    $spatialPos.set(home)
  }
}

function animate(duration: number, apply: (progress: number) => void) {
  const start = performance.now()

  const step = (now: number) => {
    const t = clamp((now - start) / duration, 0, 1)
    apply(t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) ** 2)

    if (t < 1) {
      frame = requestAnimationFrame(step)
    }
  }

  let frame = requestAnimationFrame(step)

  return () => cancelAnimationFrame(frame)
}

function resizeSprite(instant = true) {
  stopScale?.()
  const target = fittedScale()
  const start = $spatialScale.get()

  if (instant || reduceMotion() || Math.abs(start - target) < 0.01) {
    $spatialScale.set(target)
    layout()

    return
  }

  stopScale = animate(300, progress => {
    $spatialScale.set(progress === 1 ? target : start + progress * (target - start))
    layout()
  })
}

export function cancelMovement(): void {
  stopStroll?.()
  stopStroll = undefined

  if ($spatialLocomotion.get() === 'stroll') {
    $spatialLocomotion.set('still')
  }
}

function stroll() {
  const start = $spatialPos.get()
  const distance = 40 + Math.random() * 80

  const target = safePosition({
    x: $homePosition.get().x + (Math.random() < 0.5 ? -distance : distance),
    y: $homePosition.get().y + (Math.random() - 0.5) * distance * 0.5
  })

  const dx = target.x - start.x,
    dy = target.y - start.y

  $spatialLocomotion.set('stroll')
  stopStroll = animate(Math.max((Math.hypot(dx, dy) * 1000) / 90, 600), progress => {
    $spatialPos.set(safePosition({ x: start.x + dx * progress, y: start.y + dy * progress }))

    if (progress === 1) {
      cancelMovement()
    }
  })
}

export function syncDefaultScale({ scale }: DesktopSpriteScalePayload): void {
  if (!Number.isFinite(scale)) {
    return
  }

  const value = clamp(scale, min, max)

  if (value === $defaultScale.get()) {
    return
  }

  $defaultScale.set(value)
  cancelMovement()
  resizeSprite(false)
}

export function setDefaultScale(scale: number): void {
  if (!Number.isFinite(scale)) {
    return
  }

  const value = clamp(scale, min, max)

  if (value === $defaultScale.get()) {
    return
  }

  syncDefaultScale({ scale: value })
  persistString(SCALE_KEY, String(value))
  void shellApi()
    .sprite.setDefaultScale({ scale: value })
    .catch(error => {
      log.warn('spatial', 'Could not change scale', error)
      notify({ kind: 'error', message: getStrings().settings.companion.scaleFailed })
    })
}

export function returnToHomePosition(): void {
  cancelMovement()
  $spatialLocomotion.set('still')
  $spatialPos.set($homePosition.get())
}

export function startDrag(): void {
  positionVersion++
  clearSpriteGesture()
  cancelMovement()
  $spatialLocomotion.set('drag')
  holdInteracting()
}

export function updateDragPosition(pos: Position): void {
  const viewport = $viewport.get()
  const c = spriteContentBox(viewport, contentBounds(), $spatialScale.get())
  const w = baseSpriteSize(viewport.height).width * $spatialScale.get()
  $spatialPos.set({
    x: clamp(pos.x, -w * 0.8, viewport.width - w * 0.2),
    y: clamp(pos.y, -c.top, viewport.height - c.bottom)
  })
}

function savePosition() {
  const version = ++positionVersion
  void shellApi()
    .sprite.setPosition($homePosition.get())
    .catch(error => {
      if (version !== positionVersion) {
        return
      }

      log.warn('spatial', 'Could not save position', error)
      notify({ kind: 'error', message: getStrings().settings.companion.positionFailed })
    })
}

export function settlePosition(pos: Position, cancelled = false) {
  const safe = safePosition(pos)
  const perch = cancelled ? null : perchToEdge(safe, $viewport.get(), contentBounds(), $spatialScale.get())
  saved = perch ?? safe
  layout()
  savePosition()
}

export function endDragAt(pos: Position, cancelled = false): void {
  $spatialLocomotion.set('still')
  settlePosition(pos, cancelled)

  if (!cancelled) {
    playSpriteGesture({ kind: 'land' })
  }

  holdInteracting(cancelled ? 0 : 500)
}

export function resetToHomePosition(): void {
  saved = null
  cancelMovement()
  $spatialLocomotion.set('still')
  resizeSprite()
  savePosition()
}

export function initSpatial(): () => void {
  let disposed = false
  let timer: ReturnType<typeof setTimeout>
  const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')

  const paused = () =>
    $surfaceScreenLocked.get() || !$spriteStageShown.get() || $presentation.get().fullscreen || document.hidden

  const reevaluate = () => {
    if (paused()) {
      clearSpriteGesture()
      cancelMovement()
    }

    if ($effectiveTier.get() === 'still' || motionQuery.matches) {
      cancelMovement()
    }
  }

  const scheduleStroll = () => {
    timer = setTimeout(
      () => {
        if (disposed) {
          return
        }

        if (
          !paused() &&
          !motionQuery.matches &&
          $effectiveTier.get() !== 'still' &&
          $spriteState.get() === 'idle' &&
          $spatialLocomotion.get() === 'still' &&
          Math.random() < 0.5
        ) {
          stroll()
        }

        scheduleStroll()
      },
      (3 + Math.random() * 5) * 60000
    )
  }

  const resize = () => {
    $viewport.set({ width: window.innerWidth, height: window.innerHeight })
    cancelMovement()
    resizeSprite()
  }

  const offs = [
    shellApi().sprite.onDefaultScaleChanged(syncDefaultScale),
    registerStorageClearHandler(() => {
      cancelMovement()
      clearSpriteGesture()
    }),
    $presentation.listen(reevaluate),
    $surfaceOpen.listen(reevaluate),
    $surfaceSpriteVisible.listen(reevaluate),
    $surfaceScreenLocked.listen(reevaluate),
    $effectiveTier.listen(reevaluate),
    $spriteContentRect.listen(rect => {
      if (rect) {
        resizeSprite()
      }
    })
  ]

  const version = positionVersion
  void shellApi()
    .sprite.getPosition()
    .then(position => {
      if (disposed || !position || version !== positionVersion) {
        return
      }

      saved = { x: position.x, y: position.y }
      layout()
    })
    .catch(error => log.warn('spatial', 'Could not restore saved position', error))

  resize()
  scheduleStroll()
  window.addEventListener('resize', resize)
  document.addEventListener('visibilitychange', reevaluate)
  motionQuery.addEventListener('change', reevaluate)

  return () => {
    disposed = true
    clearTimeout(timer)
    offs.forEach(off => off())
    motionQuery.removeEventListener('change', reevaluate)
    window.removeEventListener('resize', resize)
    document.removeEventListener('visibilitychange', reevaluate)
    cancelMovement()
    stopScale?.()
  }
}
