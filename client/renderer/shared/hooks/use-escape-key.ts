import { useEffect } from 'react'

import { usePanelActivity } from '../context/panel-activity'

import { useLatestRef } from './use-latest-ref'

export interface UseEscapeKeyOptions {
  enabled?: boolean
  busy?: boolean
  capture?: boolean
  preventDefault?: boolean
  stopPropagation?: boolean
}

// 同一窗口的嵌套菜单和对话框只关闭最后打开的一层。
const layers: symbol[] = []

export function useEscapeKey(
  handler: () => void,
  {
    enabled = true,
    busy = false,
    capture = true,
    preventDefault = true,
    stopPropagation = true
  }: UseEscapeKeyOptions = {}
): void {
  const handlerRef = useLatestRef(handler)
  const busyRef = useLatestRef(busy)
  const panelActive = usePanelActivity()

  useEffect(() => {
    if (!enabled || !panelActive) {
      return
    }

    const layer = Symbol()
    layers.push(layer)

    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || layers.at(-1) !== layer || busyRef.current) {
        return
      }

      if (preventDefault) {
        e.preventDefault()
      }

      if (stopPropagation) {
        e.stopPropagation()
      }

      handlerRef.current()
    }

    window.addEventListener('keydown', onKey, capture)

    return () => {
      layers.splice(layers.indexOf(layer), 1)
      window.removeEventListener('keydown', onKey, capture)
    }
  }, [enabled, panelActive, busyRef, capture, preventDefault, stopPropagation, handlerRef])
}
