import { useStore } from '@nanostores/react'
import type React from 'react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { probeInteractiveRegions, useInteractiveRegion } from '@/shared/lib/interactive-regions'
import { log } from '@/shared/lib/log'
import { shellApi } from '@/shared/platform/desktop'
import { $presentation } from '@/shared/store/presentation'
import { $theme } from '@/shared/store/theme'
import { useStrings } from '@/shared/strings'
import {
  type AvatarOrbitAction,
  type AvatarOrbitApp,
  avatarOrbitContains,
  type AvatarOrbitEntry,
  type AvatarOrbitGeometry,
  type AvatarOrbitView,
  getAvatarOrbitLayout
} from '@client-shared/desktop-avatar-orbit'
import type { AppPage } from '@ipc/contracts'

import { DesktopAvatarOrbitEntries } from './desktop-avatar-orbit-entries'
import { DesktopAvatarSignal } from './desktop-avatar-signal'
import { DesktopCompanionBubble } from './desktop-companion-bubble'
import type { DesktopWindowState } from './desktop-layout'
import styles from './desktop.module.css'

const OPEN_DELAY = 80
const CLOSE_DELAY = 160
const DESKTOP_ORIGIN = { x: 0, y: 0 }
let nextOrbitId = 0

interface OrbitSession {
  epoch: number
  id: number
  trigger: 'pointer' | 'keyboard'
  geometry: AvatarOrbitGeometry
}

function closeNativeOrbit({ epoch, id }: OrbitSession): void {
  void shellApi()
    .avatarOrbit.set({ epoch, id, content: null })
    .catch(error => log.warn('avatar-orbit', 'closing orbit failed', error))
}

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
  const theme = useStore($theme)
  const [session, setSession] = useState<OrbitSession | null>(null)
  const [fallbackId, setFallbackId] = useState<number | null>(null)
  const [hovered, setHovered] = useState<AvatarOrbitApp | null>(null)
  const [focused, setFocused] = useState<AvatarOrbitView['focused']>(null)
  const [contextMenu, setContextMenu] = useState<{ app: AvatarOrbitApp } | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const avatarRef = useRef<HTMLButtonElement>(null)
  const sessionRef = useRef<OrbitSession | null>(null)
  const openTimer = useRef<number | undefined>(undefined)
  const closeTimer = useRef<number | undefined>(undefined)
  const pointerInside = useRef(false)
  const suppressFocusOpen = useRef(false)
  const enabled = menuEnabled && !blockingOverlay
  const fallback = session !== null && fallbackId === session.id
  const menu = contextMenu?.app ?? null

  const cancelClose = useCallback((): void => {
    window.clearTimeout(closeTimer.current)
    closeTimer.current = undefined
  }, [])

  const hide = useCallback(
    (restoreFocus = true): void => {
      const current = sessionRef.current
      window.clearTimeout(openTimer.current)
      openTimer.current = undefined
      cancelClose()

      if (!current) {
        return
      }

      sessionRef.current = null

      const active = document.activeElement

      if (restoreFocus && active !== avatarRef.current && rootRef.current?.contains(active)) {
        suppressFocusOpen.current = true
        avatarRef.current?.focus()
        suppressFocusOpen.current = false
      }

      setSession(null)
      setHovered(null)
      setFocused(null)
      setContextMenu(null)
      closeNativeOrbit(current)
    },
    [cancelClose]
  )

  const show = useCallback(
    (trigger: OrbitSession['trigger']): void => {
      window.clearTimeout(openTimer.current)
      openTimer.current = undefined

      if (!enabled || sessionRef.current || !avatarRef.current) {
        return
      }

      const { x, y, width, height } = avatarRef.current.getBoundingClientRect()

      const next: OrbitSession = {
        epoch: presentation.stageEpoch,
        id: ++nextOrbitId,
        trigger,
        geometry: {
          anchor: { x, y, width, height },
          viewport: { width: window.innerWidth, height: window.innerHeight },
          iconSize
        }
      }

      onDismissPopups()
      sessionRef.current = next
      setSession(next)
    },
    [enabled, iconSize, onDismissPopups, presentation.stageEpoch]
  )

  const scheduleClose = useCallback((): void => {
    const current = sessionRef.current

    if (!current || closeTimer.current !== undefined) {
      return
    }

    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = undefined
      const keyboardFocus = current.trigger === 'keyboard' && rootRef.current?.contains(document.activeElement)

      if (sessionRef.current === current && !pointerInside.current && !keyboardFocus) {
        hide()
      }
    }, CLOSE_DELAY)
  }, [hide])

  const closeMenu = useCallback((app: AvatarOrbitApp, restoreFocus: boolean): void => {
    if (restoreFocus && rootRef.current?.contains(document.activeElement)) {
      rootRef.current.querySelector<HTMLButtonElement>(`[data-orbit-app="${app}"]`)?.focus({ preventScroll: true })
    }

    setContextMenu(null)
  }, [])

  const applyAction = useCallback(
    ({ kind, app }: AvatarOrbitAction): void => {
      if (kind === 'context-menu') {
        setContextMenu({ app })
      } else if (kind === 'close-window') {
        onClose(app)
        closeMenu(app, true)
      } else {
        hide()

        if (app === 'chat') {
          onOpenCompanion()
        } else {
          onActivate(app)
        }
      }
    },
    [closeMenu, hide, onActivate, onClose, onOpenCompanion]
  )

  const entries = useMemo(() => {
    const entry = (app: AvatarOrbitApp, itemUnread = false): AvatarOrbitEntry => {
      const itemWindow = windows.find(item => item.id === app)

      return {
        title: t[app],
        label: [
          t[app],
          itemWindow && t.running,
          itemWindow?.minimized && t.minimizedWindow,
          itemUnread && dict.living.rail.unread
        ]
          .filter(Boolean)
          .join(' · '),
        current: activeWindow === app,
        running: itemWindow !== undefined,
        minimized: itemWindow?.minimized ?? false,
        unread: itemUnread
      }
    }

    return {
      creation: entry('creation', creationAttention),
      life: entry('life', lifeUnread),
      chat: entry('chat', unread),
      companion: entry('companion'),
      settings: entry('settings')
    }
  }, [activeWindow, creationAttention, dict.living.rail.unread, lifeUnread, t, unread, windows])

  const view = useMemo<AvatarOrbitView>(
    () => ({ entries, listLabel: t.builtinEntries, closeLabel: t.closeWindow, theme, hovered, focused, menu }),
    [entries, focused, hovered, menu, t.builtinEntries, t.closeWindow, theme]
  )

  const layout = useMemo(() => (session ? getAvatarOrbitLayout(session.geometry) : null), [session])

  useEffect(() => {
    if (!enabled) {
      hide()
    }
  }, [enabled, hide])

  useEffect(() => {
    hide()
  }, [
    hide,
    iconSize,
    presentation.stageEpoch,
    presentation.workArea?.height,
    presentation.workArea?.width,
    presentation.workArea?.x,
    presentation.workArea?.y
  ])

  useEffect(
    () =>
      shellApi().avatarOrbit.onNotice(notice => {
        if (notice.id !== sessionRef.current?.id) {
          return
        }

        switch (notice.kind) {
          case 'failed':
            setFallbackId(notice.id)

            break

          case 'dismissed':
            hide()

            break

          case 'action':
            applyAction(notice.action)

            break

          case 'pointer':
            pointerInside.current = notice.inside
            setHovered(notice.hovered)

            if (notice.inside) {
              cancelClose()
            } else {
              scheduleClose()
            }

            break
        }
      }),
    [applyAction, cancelClose, hide, scheduleClose]
  )

  useEffect(() => {
    if (!session || !enabled) {
      return
    }

    void shellApi()
      .avatarOrbit.set({ epoch: session.epoch, id: session.id, content: { geometry: session.geometry, view } })
      .catch(error => {
        if (sessionRef.current === session) {
          log.warn('avatar-orbit', 'updating orbit failed', error)
          hide()
        }
      })
  }, [enabled, hide, session, view])

  useLayoutEffect(() => {
    if (contextMenu) {
      rootRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true })
    }
  }, [contextMenu])

  useEffect(() => {
    if (!session) {
      return
    }

    const close = (): void => hide()

    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault()
        event.stopPropagation()

        if (menu) {
          closeMenu(menu, true)
        } else {
          hide()
        }
      }
    }

    const onPointerDown = (event: PointerEvent): void => {
      if (menu && event.target instanceof Element && !event.target.closest('[role="menu"]')) {
        closeMenu(menu, false)
      }
    }

    window.addEventListener('blur', close)
    window.addEventListener('resize', close)
    window.addEventListener('scroll', close, true)
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onPointerDown)

    return () => {
      window.removeEventListener('blur', close)
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onPointerDown)
    }
  }, [closeMenu, hide, menu, session])

  useEffect(
    () => () => {
      window.clearTimeout(openTimer.current)
      cancelClose()

      if (sessionRef.current) {
        closeNativeOrbit(sessionRef.current)
      }
    },
    [cancelClose]
  )

  useInteractiveRegion('desktop-avatar-orbit', avatarRef)
  useInteractiveRegion(
    'desktop-avatar-orbit-fallback',
    rootRef,
    () => {
      if (!fallback || !layout) {
        return null
      }

      const { x, y, width, height } = layout.bounds

      return new DOMRect(x, y, width, height)
    },
    (x, y) =>
      Boolean(
        layout?.slots.some(
          slot =>
            avatarOrbitContains(slot.button, { x, y }) ||
            (slot.app === menu && avatarOrbitContains(slot.menu, { x, y }))
        )
      )
  )

  useEffect(() => {
    probeInteractiveRegions()
  }, [fallback, menu])

  return (
    <div
      className={styles.avatarMenu}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          hide(false)
        }
      }}
      onPointerEnter={event => {
        if (event.pointerType !== 'mouse' || sessionRef.current) {
          return
        }

        pointerInside.current = true

        if (enabled && openTimer.current === undefined) {
          openTimer.current = window.setTimeout(() => {
            openTimer.current = undefined

            if (pointerInside.current) {
              show('pointer')
            }
          }, OPEN_DELAY)
        }
      }}
      onPointerLeave={event => {
        if (event.pointerType !== 'mouse' || sessionRef.current) {
          return
        }

        window.clearTimeout(openTimer.current)
        openTimer.current = undefined
        pointerInside.current = false
      }}
      ref={rootRef}
    >
      <button
        aria-controls="desktop-avatar-entries"
        aria-expanded={session !== null}
        aria-label={unread ? t.openUnread : t.companion}
        className={`${styles.avatarCircle} ${styles.avatarButton}`}
        data-unread={unread}
        onClick={() => {
          hide()
          onOpenCompanion()
        }}
        onFocus={event => {
          setFocused(null)

          if (!suppressFocusOpen.current && event.currentTarget.matches(':focus-visible')) {
            show('keyboard')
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
      <div id="desktop-avatar-entries">
        {layout && (
          <DesktopAvatarOrbitEntries
            layout={layout}
            onAction={applyAction}
            onFocus={setFocused}
            origin={DESKTOP_ORIGIN}
            surface={fallback ? 'fallback' : 'keyboard'}
            view={view}
          />
        )}
      </div>
      <DesktopCompanionBubble onOpen={onOpenCompanion} visible={bubbleVisible && !session} />
    </div>
  )
}
