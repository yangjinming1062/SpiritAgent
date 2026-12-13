import { type KeyboardEvent, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'

import { usePanelActivity } from '@/shared/context/panel-activity'
import { moveMenuFocus } from '@/shared/lib/focus-cycle'
import { CaptureWindowIdContext, probeInteractiveRegions } from '@/shared/lib/interactive-regions'

import { useEscapeKey } from './use-escape-key'

// 进入浏览器顶层，保留原来的 DOM 归属和键盘顺序，避开卡片与面板裁剪。
export function useAnchoredMenu(open: boolean, side: 'left' | 'right' = 'left') {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const menu = ref.current
    const anchor = menu?.parentElement

    if (!open || !menu || !anchor) {
      return
    }

    menu.showPopover()

    const update = () => {
      const rect = anchor.getBoundingClientRect()
      const above = Math.min(rect.top - 10, window.innerHeight - 12)
      const below = window.innerHeight - Math.max(2, rect.bottom) - 10
      const up = below < menu.scrollHeight && above > below
      const style = menu.style
      style.minWidth = `${Math.min(rect.width, window.innerWidth - 12)}px`
      style.maxWidth = `${window.innerWidth - 12}px`
      style.maxHeight = `${Math.max(0, Math.min(288, up ? above : below))}px`
      const left = side === 'right' ? rect.right - menu.offsetWidth : rect.left
      style.left = `${Math.max(6, Math.min(window.innerWidth - menu.offsetWidth - 6, left))}px`
      style.top = `${up ? above - menu.offsetHeight + 6 : window.innerHeight - below - 6}px`
    }

    const scroll = (e: Event) => {
      if (e.target !== menu) {
        update()
      }
    }

    update()
    const observer = new ResizeObserver(update)
    observer.observe(anchor)
    observer.observe(menu)
    window.addEventListener('scroll', scroll, true)
    window.addEventListener('resize', update)

    return () => {
      observer.disconnect()
      window.removeEventListener('scroll', scroll, true)
      window.removeEventListener('resize', update)

      if (menu.matches(':popover-open')) {
        menu.hidePopover()
      }
    }
  }, [open, side])

  return ref
}

export function usePointMenu(position: { x: number; y: number } | null) {
  const ref = useRef<HTMLDivElement>(null)
  const windowId = useContext(CaptureWindowIdContext)
  const x = position?.x
  const y = position?.y

  useLayoutEffect(() => {
    const node = ref.current

    if (!node || x === undefined || y === undefined) {
      return
    }

    const place = () => {
      node.style.left = `${Math.max(8, Math.min(x, window.innerWidth - node.offsetWidth - 8))}px`
      node.style.top = `${Math.max(8, Math.min(y, window.innerHeight - node.offsetHeight - 8))}px`
      probeInteractiveRegions(windowId)
    }

    place()
    node.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true })
    const observer = new ResizeObserver(place)
    observer.observe(node)
    window.addEventListener('resize', place)

    return () => {
      observer.disconnect()
      window.removeEventListener('resize', place)
    }
  }, [x, y, windowId])

  return ref
}

export function useButtonPopup(enabled: boolean, side: 'left' | 'right' = 'right') {
  const active = usePanelActivity()
  const [expanded, setExpanded] = useState(false)
  const open = expanded && active && enabled
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useAnchoredMenu(open, side)

  const close = () => {
    setExpanded(false)
    triggerRef.current?.focus({ preventScroll: true })
  }

  useEscapeKey(close, { enabled: open })
  useEffect(() => {
    if (!open) {
      if (expanded) {
        setExpanded(false)
      }

      return
    }

    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        setExpanded(false)
      }
    }

    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) {
        setExpanded(false)
      }
    })

    if (triggerRef.current) {
      observer.observe(triggerRef.current)
    }

    document.addEventListener('pointerdown', dismiss, true)

    return () => {
      observer.disconnect()
      document.removeEventListener('pointerdown', dismiss, true)
    }
  }, [open, expanded])

  return { open, setExpanded, close, rootRef, triggerRef, menuRef }
}

export function useActionMenu(enabled = true, side: 'left' | 'right' = 'right') {
  const { open, setExpanded, close, rootRef, triggerRef, menuRef } = useButtonPopup(enabled, side)
  const last = useRef(false)
  useLayoutEffect(() => {
    const menu = menuRef.current

    if (open && menu) {
      const actions = menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')

      const first = last.current ? actions[actions.length - 1] : actions[0]

      ;(first ?? menu).focus()
    }
  }, [open, menuRef])

  return {
    rootRef,
    open,
    close,
    trigger: {
      'aria-expanded': open,
      'aria-haspopup': 'menu' as const,
      ref: triggerRef,
      onClick: () => {
        last.current = false
        setExpanded(!open)
      },
      onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          last.current = event.key === 'ArrowUp'
          setExpanded(true)
        }
      }
    },
    menu: {
      ref: menuRef,
      role: 'menu',
      popover: 'manual' as const,
      tabIndex: -1,
      onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.key === 'Tab') {
          close()
        } else {
          moveMenuFocus(event)
        }
      }
    }
  }
}
