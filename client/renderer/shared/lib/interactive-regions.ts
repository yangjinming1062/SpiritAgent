import { createContext, type RefObject, useContext, useEffect, useRef } from 'react'

import { log } from '@/shared/lib/log'
import { shellApi } from '@/shared/platform/desktop'

// 当前窗口的鼠标捕获 ID：精灵窗取默认 0，完整入口在渲染根部提供 1，经 Portal 挂载的弹层同样继承。
export const CaptureWindowIdContext = createContext<number>(0)

export type InteractiveRegion = {
  getRect: () => DOMRect | null
  hitTest?: (x: number, y: number) => boolean
  id: string
}

interface GlobalInteractiveState {
  captureHoldsByWindow: Map<number, Set<symbol>>
  lastPointsByWindow: Map<number, { x: number; y: number }>
  probesByWindow: Map<number, () => void>
  regionsByWindow: Map<number, Map<string, InteractiveRegion>>
  releaseTimers: Map<number, ReturnType<typeof setTimeout>>
}

declare global {
  var __spiritagent_interactive_state__: GlobalInteractiveState | undefined
}

const state = (globalThis.__spiritagent_interactive_state__ ??= {
  captureHoldsByWindow: new Map(),
  lastPointsByWindow: new Map(),
  probesByWindow: new Map(),
  regionsByWindow: new Map(),
  releaseTimers: new Map()
})

/** 手势期间保持窗口接收鼠标；返回的释放函数可重复调用。 */
export function holdWindowMouseCapture(windowId = 0): () => void {
  const holds = state.captureHoldsByWindow.get(windowId) ?? new Set<symbol>()
  state.captureHoldsByWindow.set(windowId, holds)
  const token = Symbol()
  holds.add(token)
  probeInteractiveRegions(windowId)

  return () => {
    if (holds.delete(token)) {
      probeInteractiveRegions(windowId)
    }
  }
}

function bucket(windowId: number): Map<string, InteractiveRegion> {
  let m = state.regionsByWindow.get(windowId)

  if (!m) {
    m = new Map()
    state.regionsByWindow.set(windowId, m)
  }

  return m
}

function registerInteractiveRegion(
  id: string,
  getRect: () => DOMRect | null,
  windowId: number = 0,
  hitTest?: (x: number, y: number) => boolean
): void {
  const m = bucket(windowId)
  m.set(id, { getRect, hitTest, id })
  probeInteractiveRegions(windowId)
}

function unregisterInteractiveRegion(id: string, windowId: number = 0): void {
  const m = bucket(windowId)

  if (!m.delete(id)) {
    return
  }

  probeInteractiveRegions(windowId)
}

function setCaptureProbe(fn: (() => void) | null, windowId: number = 0): void {
  if (fn === null) {
    state.probesByWindow.delete(windowId)
  } else {
    state.probesByWindow.set(windowId, fn)
  }
}

// 指针静止时，异步命中结果也需要触发复查。
export function probeInteractiveRegions(windowId?: number): void {
  if (windowId !== undefined) {
    state.probesByWindow.get(windowId)?.()
  } else {
    for (const probe of state.probesByWindow.values()) {
      probe()
    }
  }
}

function hitRegion(region: InteractiveRegion | undefined, x: number, y: number): boolean {
  const rect = region?.getRect()

  return Boolean(
    rect && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom && region?.hitTest?.(x, y) !== false
  )
}

export function isPointInteractive(x: number, y: number, windowId: number = 0): boolean {
  for (const region of bucket(windowId).values()) {
    if (hitRegion(region, x, y)) {
      return true
    }
  }

  return false
}

export function isRegionHit(id: string, x: number, y: number, windowId: number = 0): boolean {
  return hitRegion(bucket(windowId).get(id), x, y)
}

const defaultGetRect = (el: HTMLElement): DOMRect | null => el.getBoundingClientRect()

export function useInteractiveRegion(
  id: string,
  ref: RefObject<HTMLElement | null>,
  getRect: (el: HTMLElement) => DOMRect | null = defaultGetRect,
  hitTest?: (x: number, y: number) => boolean,
  windowId?: number
): void {
  const contextWindowId = useContext(CaptureWindowIdContext)
  const regionWindowId = windowId ?? contextWindowId
  const getRectRef = useRef(getRect)
  getRectRef.current = getRect
  const hitTestRef = useRef(hitTest)
  hitTestRef.current = hitTest

  useEffect(() => {
    registerInteractiveRegion(
      id,
      () => {
        const el = ref.current

        return el ? getRectRef.current(el) : null
      },
      regionWindowId,
      (x, y) => (hitTestRef.current ? hitTestRef.current(x, y) : true)
    )

    return () => unregisterInteractiveRegion(id, regionWindowId)
  }, [id, ref, regionWindowId])

  useEffect(() => {
    probeInteractiveRegions(regionWindowId)
  }, [hitTest, regionWindowId])
}

export interface WindowMouseCaptureOptions {
  /** 探针所有者卸载后窗口的穿透状态；整屏透明宿主必须为 true。 */
  inactiveIgnore?: boolean
  releaseDelayMs?: number
  setIgnoreMouseEvents?: (payload: { forward?: boolean; ignore: boolean }) => Promise<void>
  /** 主进程复位穿透后交回的真实光标；reset 为真时同时清掉上一代捕获占用。 */
  subscribeInputSync?: (callback: (payload: { reset: boolean; x: number; y: number }) => void) => () => void
  subscribePointerPosition?: (callback: (point: { x: number; y: number }) => void) => () => void
}

// 状态与定时器挂在 globalThis 并在卸载时取消，避免 HMR 重载期间遗留定时器把窗口置为 ignore。
export function useWindowMouseCapture(windowId: number = 0, options?: WindowMouseCaptureOptions): void {
  const setIgnoreFnRef = useRef(options?.setIgnoreMouseEvents)
  setIgnoreFnRef.current = options?.setIgnoreMouseEvents
  const releaseDelayRef = useRef(options?.releaseDelayMs ?? 100)
  releaseDelayRef.current = options?.releaseDelayMs ?? 100
  const inactiveIgnore = options?.inactiveIgnore ?? false
  const subscribeInputSync = options?.subscribeInputSync
  const subscribePointerPosition = options?.subscribePointerPosition

  useEffect(() => {
    let active = true
    let probeErrorLogged = false
    let requestedIgnore: boolean | undefined
    let generation = 0
    let retry: ReturnType<typeof setTimeout> | undefined

    const setIgnoreMouseEvents = (ignore: boolean, attempt = 0) => {
      if (requestedIgnore === ignore) {
        return
      }

      clearTimeout(retry)
      requestedIgnore = ignore
      const current = ++generation
      const payload = { forward: ignore, ignore }
      const custom = setIgnoreFnRef.current

      void (custom ? custom(payload) : shellApi().sprite.setIgnoreMouseEvents(payload)).catch(error => {
        if (generation !== current) {
          return
        }

        // 静止光标没有下一次 mousemove。新指令和卸载会取消旧重试。
        if (active && attempt < 2) {
          retry = setTimeout(
            () => {
              requestedIgnore = undefined
              setIgnoreMouseEvents(ignore, attempt + 1)
            },
            80 * (attempt + 1)
          )
        } else {
          requestedIgnore = undefined
          log.warn('interactive-regions', 'setIgnoreMouseEvents failed', error)
        }
      })
    }

    const cancelPendingRelease = () => {
      const timer = state.releaseTimers.get(windowId)

      if (timer) {
        clearTimeout(timer)
        state.releaseTimers.delete(windowId)
      }
    }

    const captureImmediate = () => {
      cancelPendingRelease()
      setIgnoreMouseEvents(false)
    }

    const releaseCapture = () => {
      if (requestedIgnore === true || state.releaseTimers.has(windowId)) {
        return
      }

      if (releaseDelayRef.current <= 0) {
        setIgnoreMouseEvents(true)

        return
      }

      const timer = setTimeout(() => {
        state.releaseTimers.delete(windowId)

        if (!state.captureHoldsByWindow.get(windowId)?.size) {
          setIgnoreMouseEvents(true)
        }
      }, releaseDelayRef.current)

      state.releaseTimers.set(windowId, timer)
    }

    const probe = () => {
      if (state.captureHoldsByWindow.get(windowId)?.size) {
        captureImmediate()

        return
      }

      const p = state.lastPointsByWindow.get(windowId)

      if (!p) {
        return
      }

      let interactive = false

      try {
        interactive = isPointInteractive(p.x, p.y, windowId)
      } catch (error) {
        // 命中数据异常不能让整屏宿主停在不穿透；按非交互处理并限频记录。
        if (!probeErrorLogged) {
          probeErrorLogged = true
          log.warn('interactive-regions', 'interactive probe failed', error)
        }
      }

      if (interactive) {
        captureImmediate()
      } else {
        releaseCapture()
      }
    }

    setCaptureProbe(probe, windowId)

    // 指针全部抬起或窗口失焦都意味着手势结束；组件遗漏释放时在这里兜底，避免整屏停在不穿透。
    const clearHolds = () => {
      const holds = state.captureHoldsByWindow.get(windowId)

      if (!holds?.size) {
        return
      }

      holds.clear()
      probe()
    }

    const onPointerRelease = (event: PointerEvent) => {
      if (event.buttons === 0) {
        clearHolds()
      }
    }

    const unsubscribeInputSync = subscribeInputSync?.(({ reset, x, y }) => {
      if (!active) {
        return
      }

      if (reset) {
        // 主进程已复位为穿透；先清掉上一代占用与待释放计时，避免 probe 立刻把复位撤销。
        state.captureHoldsByWindow.get(windowId)?.clear()
        cancelPendingRelease()
        requestedIgnore = undefined
        setIgnoreMouseEvents(true)
      }

      state.lastPointsByWindow.set(windowId, { x, y })
      probe()
    })

    window.addEventListener('pointerup', onPointerRelease)
    window.addEventListener('pointercancel', onPointerRelease)
    window.addEventListener('blur', clearHolds)

    const updatePointerPosition = (point: { x: number; y: number }) => {
      if (!active) {
        return
      }

      state.lastPointsByWindow.set(windowId, point)
      probe()
    }

    const onMouseMove = (e: MouseEvent) => updatePointerPosition({ x: e.clientX, y: e.clientY })

    const unsubscribePointerPosition = subscribePointerPosition?.(point => {
      // 采样仅补偿失焦窗口；恢复焦点后不能用迟到旧点覆盖实时鼠标事件。
      if (!document.hasFocus()) {
        updatePointerPosition(point)
      }
    })

    window.addEventListener('mousemove', onMouseMove, { passive: true })
    window.addEventListener('focus', probe)

    // 挂载时立即执行一次 probe，以便在热重启/重新挂载时恢复上一次已知鼠标位置的交互态
    probe()

    return () => {
      active = false
      clearTimeout(retry)
      state.captureHoldsByWindow.delete(windowId)
      unsubscribeInputSync?.()
      unsubscribePointerPosition?.()
      window.removeEventListener('mousemove', onMouseMove)
      window.removeEventListener('focus', probe)
      window.removeEventListener('pointerup', onPointerRelease)
      window.removeEventListener('pointercancel', onPointerRelease)
      window.removeEventListener('blur', clearHolds)
      cancelPendingRelease()
      setCaptureProbe(null, windowId)
      state.lastPointsByWindow.delete(windowId)
      setIgnoreMouseEvents(inactiveIgnore)
    }
  }, [inactiveIgnore, subscribeInputSync, subscribePointerPosition, windowId])
}
