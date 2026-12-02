import { useStore } from '@nanostores/react'
import type React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'

import { probeInteractiveRegions, useInteractiveRegion } from '@/shared/lib/interactive-regions'
import { $presentation } from '@/shared/store/presentation'
import { useStrings } from '@/shared/strings'
import type { AppPage } from '@ipc/contracts'

import { DesktopAvatarSignal } from './desktop-avatar-signal'
import { DesktopCompanionBubble } from './desktop-companion-bubble'
import type { DesktopWindowState } from './desktop-layout'
import styles from './desktop.module.css'

const ORBIT_APPS = ['chat', 'life', 'creation', 'companion', 'settings'] as const
const ORBIT_ANGLES = [150, 120, 90, 60, 30] as const
const OPEN_DELAY = 80
const CLOSE_DELAY = 160

type OrbitApp = (typeof ORBIT_APPS)[number]

export function DesktopAvatarOrbit({
  activeWindow,
  blockingOverlay,
  bubbleVisible,
  creationAttention,
  iconSize,
  lifeUnread,
  menuEnabled,
  onActivate,
  onClose,
  onDismissPopups,
  onOpenCompanion,
  portrait,
  unread,
  windows
}: {
  activeWindow: AppPage | undefined
  /** 需要保留的弹层（如控制面板）；dock 菜单可被悬停顶替。 */
  blockingOverlay: boolean
  bubbleVisible: boolean
  creationAttention: boolean
  iconSize: number
  lifeUnread: boolean
  menuEnabled: boolean
  onActivate: (id: AppPage) => void
  onClose: (id: AppPage) => void
  onDismissPopups: () => void
  onOpenCompanion: () => void
  portrait: string | null
  unread: boolean
  windows: DesktopWindowState[]
}): React.JSX.Element {
  const dict = useStrings()
  const t = dict.desktopShell
  const presentation = useStore($presentation)
  const [open, setOpen] = useState(false)
  const [hint, setHint] = useState<{ id: OrbitApp; x: number; bottom: number } | null>(null)
  const [menu, setMenu] = useState<{ id: OrbitApp; x: number; bottom: number } | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const fanRef = useRef<HTMLDivElement>(null)
  const avatarRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const openTimer = useRef<number | null>(null)
  const closeTimer = useRef<number | null>(null)
  const pointerInside = useRef(false)
  const hoverBlocked = useRef(false)
  const suppressFocusOpen = useRef(false)
  const openRef = useRef(false)
  const menuOpenRef = useRef(false)
  const enabledRef = useRef(false)
  const dismissPopupsRef = useRef(onDismissPopups)
  openRef.current = open
  menuOpenRef.current = menu !== null
  enabledRef.current = menuEnabled && !blockingOverlay
  dismissPopupsRef.current = onDismissPopups

  const hide = useCallback((): void => {
    if (openTimer.current !== null) {
      window.clearTimeout(openTimer.current)
      openTimer.current = null
    }

    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }

    setMenu(null)
    setHint(null)

    if (!openRef.current) {
      return
    }

    const active = document.activeElement

    if (active !== avatarRef.current && rootRef.current?.contains(active)) {
      suppressFocusOpen.current = true
      avatarRef.current?.focus()
    }

    openRef.current = false
    menuOpenRef.current = false
    setOpen(false)
  }, [])

  const show = useCallback((): void => {
    if (openTimer.current !== null) {
      window.clearTimeout(openTimer.current)
      openTimer.current = null
    }

    if (openRef.current || !enabledRef.current) {
      return
    }

    dismissPopupsRef.current()
    openRef.current = true
    setOpen(true)
  }, [])

  const scheduleOpen = useCallback((): void => {
    if (openRef.current || openTimer.current !== null || !enabledRef.current) {
      return
    }

    openTimer.current = window.setTimeout(() => {
      openTimer.current = null

      if (pointerInside.current && enabledRef.current) {
        show()
      }
    }, OPEN_DELAY)
  }, [show])

  const scheduleClose = useCallback((): void => {
    if (openTimer.current !== null) {
      window.clearTimeout(openTimer.current)
      openTimer.current = null
    }

    if (closeTimer.current !== null) {
      return
    }

    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null

      if (pointerInside.current || menuOpenRef.current) {
        return
      }

      hide()
    }, CLOSE_DELAY)
  }, [hide])

  const closeMenu = useCallback(
    (restoreFocus = false): void => {
      menuOpenRef.current = false
      setMenu(null)

      if (restoreFocus) {
        triggerRef.current?.focus()
      }

      if (!restoreFocus && !pointerInside.current) {
        scheduleClose()
      }
    },
    [scheduleClose]
  )

  const showHint = (id: OrbitApp, trigger: HTMLButtonElement): void => {
    const rect = trigger.getBoundingClientRect()
    setHint({
      id,
      x: Math.max(90, Math.min(rect.left + rect.width / 2, window.innerWidth - 90)),
      bottom: window.innerHeight - rect.top + 8
    })
  }

  const openOrbitMenu = (id: OrbitApp, trigger: HTMLButtonElement): void => {
    if (!windows.some(item => item.id === id)) {
      return
    }

    const rect = trigger.getBoundingClientRect()
    triggerRef.current = trigger
    setHint(null)
    setMenu({
      id,
      x: Math.max(16, Math.min(rect.left + rect.width / 2 - 100, window.innerWidth - 216)),
      bottom: window.innerHeight - rect.top + 12
    })
    menuOpenRef.current = true
  }

  useEffect(() => {
    if (!menuEnabled || blockingOverlay) {
      hide()
    }
  }, [blockingOverlay, hide, menuEnabled])

  useEffect(() => {
    if (!open) {
      return
    }

    const close = (): void => hide()

    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing) {
        return
      }

      event.preventDefault()
      event.stopPropagation()

      if (menuOpenRef.current) {
        closeMenu(true)

        return
      }

      hide()
    }

    window.addEventListener('blur', close)
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', close)
    window.addEventListener('scroll', close, true)

    return () => {
      window.removeEventListener('blur', close)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [closeMenu, hide, open])

  useEffect(() => {
    hide()
  }, [
    hide,
    presentation.workArea?.height,
    presentation.workArea?.width,
    presentation.workArea?.x,
    presentation.workArea?.y
  ])

  useEffect(() => {
    probeInteractiveRegions()
  }, [menu, open])

  useEffect(() => {
    if (!menu) {
      return
    }

    const close = (): void => setMenu(null)

    const onPointerDown = (event: PointerEvent): void => {
      if (!menuRef.current?.contains(event.target as Node | null)) {
        closeMenu()
      }
    }

    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('blur', close)
    window.addEventListener('resize', close)
    window.addEventListener('scroll', close, true)

    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('blur', close)
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [closeMenu, menu])

  useEffect(() => {
    if (!menu) {
      return
    }

    const frame = window.requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLButtonElement>('button')?.focus()
    })

    return () => window.cancelAnimationFrame(frame)
  }, [menu])

  useEffect(() => {
    const clearHint = (): void => setHint(null)

    window.addEventListener('resize', clearHint)
    window.addEventListener('scroll', clearHint, true)

    return () => {
      window.removeEventListener('resize', clearHint)
      window.removeEventListener('scroll', clearHint, true)
    }
  }, [])

  useEffect(
    () => () => {
      if (openTimer.current !== null) {
        window.clearTimeout(openTimer.current)
      }

      if (closeTimer.current !== null) {
        window.clearTimeout(closeTimer.current)
      }
    },
    []
  )

  useInteractiveRegion('desktop-avatar-orbit', rootRef, element => {
    const rects = [element.getBoundingClientRect()]
    const fan = openRef.current ? fanRef.current : null

    if (fan) {
      rects.push(fan.getBoundingClientRect())
    }

    if (menuRef.current) {
      rects.push(menuRef.current.getBoundingClientRect())
    }

    const left = Math.min(...rects.map(rect => rect.left))
    const top = Math.min(...rects.map(rect => rect.top))
    const right = Math.max(...rects.map(rect => rect.right))
    const bottom = Math.max(...rects.map(rect => rect.bottom))

    return new DOMRect(left, top, right - left, bottom - top)
  })

  const item = iconSize
  const radius = Math.max(96, Math.round(iconSize * 2.5))
  const fanWidth = 2 * (radius * Math.cos((30 * Math.PI) / 180) + item / 2)
  const fanHeight = radius + item / 2

  const slots = ORBIT_ANGLES.map(angle => ({
    x: radius * Math.cos((angle * Math.PI) / 180),
    y: radius * Math.sin((angle * Math.PI) / 180)
  }))

  const handlePointerEnter = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.pointerType !== 'mouse') {
      return
    }

    pointerInside.current = true
    hoverBlocked.current = false

    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }

    scheduleOpen()
  }

  const handlePointerLeave = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.pointerType !== 'mouse') {
      return
    }

    pointerInside.current = false
    hoverBlocked.current = false

    if (openTimer.current !== null) {
      window.clearTimeout(openTimer.current)
      openTimer.current = null
    }

    scheduleClose()
  }

  return (
    <div
      className={styles.avatarMenu}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setMenu(null)
          setHint(null)
          hide()
        }
      }}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      ref={rootRef}
    >
      <button
        aria-controls="desktop-avatar-entries"
        aria-expanded={open}
        aria-label={unread ? t.openUnread : t.companion}
        className={`${styles.avatarCircle} ${styles.avatarButton}`}
        data-unread={unread}
        onClick={() => {
          hoverBlocked.current = true
          hide()
          onOpenCompanion()
        }}
        onFocus={event => {
          if (suppressFocusOpen.current) {
            suppressFocusOpen.current = false

            return
          }

          if (event.currentTarget.matches(':focus-visible')) {
            show()
          }
        }}
        ref={avatarRef}
        title={t.avatarHint}
        type="button"
      >
        <DesktopAvatarSignal unread={unread} />
        {portrait ? (
          <img alt="" className={styles.avatarPortrait} src={portrait} />
        ) : (
          <span className={styles.avatarPortrait}>{dict.brand.name.slice(0, 1)}</span>
        )}
      </button>
      <div
        className={styles.orbitFan}
        data-open={open}
        id="desktop-avatar-entries"
        inert={!open}
        ref={fanRef}
        style={
          {
            '--orbit-height': `${fanHeight}px`,
            '--orbit-item': `${item}px`,
            '--orbit-width': `${fanWidth}px`
          } as React.CSSProperties
        }
      >
        <nav aria-label={t.builtinEntries} className={styles.orbitNav}>
          {ORBIT_APPS.map((id, index) => {
            const itemWindow = windows.find(candidate => candidate.id === id)

            const itemUnread =
              id === 'chat' ? unread : id === 'life' ? lifeUnread : id === 'creation' ? creationAttention : false

            const label = [
              t[id],
              itemWindow && t.running,
              itemWindow?.minimized && t.minimizedWindow,
              itemUnread && dict.living.rail.unread
            ]
              .filter(Boolean)
              .join(' · ')

            return (
              <button
                aria-current={activeWindow === id ? 'page' : undefined}
                aria-label={label}
                className={styles.orbitItem}
                data-current={activeWindow === id}
                data-minimized={itemWindow?.minimized ?? false}
                key={id}
                onClick={() => {
                  hide()

                  if (id === 'chat') {
                    onOpenCompanion()
                  } else {
                    onActivate(id)
                  }
                }}
                onContextMenu={event => {
                  event.preventDefault()
                  openOrbitMenu(id, event.currentTarget)
                }}
                onFocus={event => showHint(id, event.currentTarget)}
                onKeyDown={event => {
                  if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                    event.preventDefault()
                    openOrbitMenu(id, event.currentTarget)
                  }
                }}
                onPointerEnter={event => showHint(id, event.currentTarget)}
                onPointerLeave={() => setHint(null)}
                style={{
                  bottom: `calc(${slots[index]?.y ?? 0}px - var(--orbit-item) / 2)`,
                  left: `calc(50% + ${slots[index]?.x ?? 0}px)`,
                  transitionDelay: open ? `${index * 20}ms` : '0ms'
                }}
                type="button"
              >
                <span aria-hidden="true" className={styles.dockGlyph} data-dock-glyph>
                  <img alt="" draggable={false} src={`${import.meta.env.BASE_URL}desktop/${id}.svg`} />
                  {itemUnread && <span className={styles.productUnread} />}
                </span>
                {itemWindow && <i aria-hidden="true" className={styles.runningDot} />}
              </button>
            )
          })}
        </nav>
      </div>
      {hint && !menu && (
        <span className={styles.productTooltip} role="tooltip" style={{ left: hint.x, bottom: hint.bottom }}>
          {t[hint.id]}
        </span>
      )}
      {menu && (
        <div
          aria-label={t[menu.id]}
          className={`${styles.dockMenu} ${styles.productMenu}`}
          onKeyDown={event => {
            if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
              event.preventDefault()
              event.stopPropagation()
              closeMenu(true)
            }
          }}
          ref={menuRef}
          role="menu"
          style={{ left: menu.x, bottom: `max(${menu.bottom}px, var(--desktop-popup-bottom))` }}
        >
          <button
            onClick={() => {
              onClose(menu.id)
              closeMenu(true)
            }}
            role="menuitem"
            type="button"
          >
            {t.closeWindow}
          </button>
        </div>
      )}
      <DesktopCompanionBubble onOpen={onOpenCompanion} visible={bubbleVisible && !open} />
    </div>
  )
}
