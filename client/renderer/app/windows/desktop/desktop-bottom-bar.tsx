import type React from 'react'
import { useRef, useState } from 'react'

import { useInteractiveRegion } from '@/shared/lib/interactive-regions'
import { DESKTOP_LAYOUT } from '@client-shared/desktop-layout'
import type { PresentationState } from '@ipc/contracts'

import { DesktopDock } from './desktop-dock'
import { useDockMagnification } from './desktop-dock-magnification'
import { DesktopDockProvider } from './desktop-dock-state'
import { DesktopRunningDock } from './desktop-running-dock'
import styles from './desktop.module.css'

export function DesktopBottomBar({
  avatar,
  menuEnabled,
  dockOverlayActive,
  onDockOpen,
  onDockOpenChange,
  overlayActive,
  railIconSize,
  stageEpoch,
  systemTray
}: {
  avatar: React.ReactNode
  menuEnabled: boolean
  dockOverlayActive: boolean
  onDockOpen: () => void
  onDockOpenChange: (open: boolean) => void
  overlayActive: boolean
  railIconSize: number
  stageEpoch: number
  systemTray: PresentationState['systemTray']
}): React.JSX.Element {
  const [dockWidth, setDockWidth] = useState(0)
  const [navigationWidth, setNavigationWidth] = useState(0)
  const barRef = useRef<HTMLElement>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  useInteractiveRegion(
    'desktop-bottom-bar',
    barRef,
    element => {
      const { x, y, width, height } = element.getBoundingClientRect()

      return new DOMRect(x, y, width, height + DESKTOP_LAYOUT.wingScrollbarGutter)
    },
    (x, y) => {
      const target = document.elementFromPoint(x, y)
      const viewport = viewportRef.current

      if (viewport && target === viewport) {
        // 滚动条接收鼠标，滚动视口中的空白交给桌面。
        const rect = viewport.getBoundingClientRect()

        const scrollbarTop = Math.min(
          rect.top + viewport.clientHeight,
          rect.bottom - DESKTOP_LAYOUT.wingScrollbarGutter
        )

        return viewport.scrollWidth > viewport.clientWidth && y >= scrollbarTop
      }

      return Boolean(target && barRef.current?.contains(target))
    }
  )
  useDockMagnification(barRef, menuEnabled && !overlayActive)

  return (
    <footer
      className={styles.bottomBar}
      data-system-tray={systemTray !== null}
      ref={barRef}
      style={
        {
          '--desktop-dock-width': `${Math.ceil(dockWidth)}px`,
          '--desktop-navigation-width': `${Math.ceil(navigationWidth)}px`
        } as React.CSSProperties
      }
    >
      <div aria-hidden="true" className={styles.bottomBarBackdrop} />
      <DesktopDockProvider
        dockOverlayActive={dockOverlayActive}
        menuEnabled={menuEnabled}
        onBeforeOpen={onDockOpen}
        onMenuOpenChange={onDockOpenChange}
        overlayBlocked={overlayActive}
      >
        <DesktopDock menuEnabled={menuEnabled} onContentWidthChange={setDockWidth} />
        <div className={styles.avatarSlot}>{avatar}</div>
        <DesktopRunningDock
          barRef={barRef}
          enabled={menuEnabled}
          onWidthChange={setNavigationWidth}
          railIconSize={railIconSize}
          stageEpoch={stageEpoch}
          systemTray={systemTray}
          viewportRef={viewportRef}
        />
      </DesktopDockProvider>
    </footer>
  )
}
