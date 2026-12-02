import type React from 'react'
import { type RefObject, useLayoutEffect, useRef, useState } from 'react'

import { ArrowLeft, ArrowRight } from '@/shared/lib/icons'
import { useStrings } from '@/shared/strings'
import { DESKTOP_LAYOUT } from '@client-shared/desktop-layout'
import type { PresentationState } from '@ipc/contracts'

import { DesktopDockItem } from './desktop-dock-item'
import { useDesktopDock } from './desktop-dock-state'
import { useDesktopTrayLayout } from './desktop-tray-layout'
import styles from './desktop.module.css'

export function DesktopRunningDock({
  barRef,
  enabled,
  onWidthChange,
  railIconSize,
  stageEpoch,
  systemTray,
  viewportRef
}: {
  barRef: RefObject<HTMLElement | null>
  enabled: boolean
  onWidthChange: (width: number) => void
  railIconSize: number
  stageEpoch: number
  systemTray: PresentationState['systemTray']
  viewportRef: RefObject<HTMLDivElement | null>
}): React.JSX.Element {
  const t = useStrings().desktopShell
  const dock = useDesktopDock()
  const trayAvailable = systemTray !== null
  const [scroll, setScroll] = useState({ left: false, right: false, arrows: false })
  const wingRef = useRef<HTMLDivElement>(null)
  const itemsRef = useRef<HTMLDivElement>(null)
  const groupRef = useRef<HTMLDivElement>(null)
  const trayRef = useRef<HTMLDivElement>(null)
  useDesktopTrayLayout({
    available: trayAvailable,
    barRef,
    enabled,
    epoch: stageEpoch,
    trayRef,
    viewportRef
  })

  useLayoutEffect(() => {
    const wing = wingRef.current
    const viewport = viewportRef.current
    const items = itemsRef.current
    const group = groupRef.current
    const tray = trayRef.current

    if (!wing || !viewport || !items || !group) {
      return
    }

    const update = (): void => {
      // 右翼展开后的弹性间距不计入固有宽度，避免托盘右对齐时推动整条底栏继续变宽。
      const style = getComputedStyle(items)
      const trayWidth = tray ? tray.getBoundingClientRect().width + Number.parseFloat(style.columnGap) : 0

      const contentWidth = Math.ceil(
        group.getBoundingClientRect().width + trayWidth + Number.parseFloat(style.paddingInlineEnd)
      )

      const available = wing.clientWidth
      const left = viewport.scrollLeft > 1
      const right = viewport.scrollWidth - viewport.clientWidth - viewport.scrollLeft > 1

      const arrows =
        contentWidth > available + 1 &&
        available >= railIconSize + 2 * (DESKTOP_LAYOUT.wingScrollSize + DESKTOP_LAYOUT.wingScrollGap)

      onWidthChange(contentWidth)
      setScroll(previous =>
        previous.left === left && previous.right === right && previous.arrows === arrows
          ? previous
          : { left, right, arrows }
      )
    }

    const observer = new ResizeObserver(update)
    observer.observe(items)
    observer.observe(group)
    observer.observe(wing)
    observer.observe(viewport)

    if (tray) {
      observer.observe(tray)
    }

    viewport.addEventListener('scroll', update)
    update()

    return () => {
      observer.disconnect()
      viewport.removeEventListener('scroll', update)
    }
  }, [onWidthChange, railIconSize, trayAvailable, viewportRef])

  const overflow = scroll.left || scroll.right

  const dismiss = (): void => {
    dock.preview.dismiss()
    dock.closeMenu()
  }

  const scrollWing = (direction: -1 | 1): void => {
    const viewport = viewportRef.current

    if (viewport) {
      viewport.scrollBy({ left: direction * Math.max(48, viewport.clientWidth * 0.8), behavior: 'instant' })
    }
  }

  return (
    <div className={styles.rightRail} data-dock-motion-group>
      <div className={styles.productWing} ref={wingRef}>
        <button
          aria-label={t.moveLeft}
          className={styles.wingScroll}
          disabled={!scroll.left}
          hidden={!scroll.arrows}
          onClick={() => scrollWing(-1)}
          title={t.moveLeft}
          type="button"
        >
          <ArrowLeft size={14} />
        </button>
        <div
          aria-label={t.title}
          className={styles.productViewport}
          data-dock-viewport
          onScroll={dismiss}
          onWheel={event => {
            const viewport = event.currentTarget

            if (viewport.scrollWidth > viewport.clientWidth && Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
              viewport.scrollLeft += event.deltaY
            }
          }}
          ref={viewportRef}
          role="group"
          tabIndex={overflow && !scroll.arrows ? 0 : undefined}
        >
          <div className={styles.productItems} ref={itemsRef}>
            <div className={styles.productGroup} ref={groupRef}>
              {dock.state.runningEntries.length > 0 && (
                <div aria-label={t.runningApps} className={styles.dockGroup} role="group">
                  {dock.state.runningEntries.map(entry => (
                    <DesktopDockItem dock={dock} entry={entry} key={entry.id} pinned={false} />
                  ))}
                </div>
              )}
            </div>
            {systemTray && (
              <div
                aria-hidden="true"
                className={styles.systemTraySlot}
                ref={trayRef}
                style={{ width: systemTray.width, height: systemTray.height }}
              />
            )}
          </div>
        </div>
        <button
          aria-label={t.moveRight}
          className={styles.wingScroll}
          disabled={!scroll.right}
          hidden={!scroll.arrows}
          onClick={() => scrollWing(1)}
          title={t.moveRight}
          type="button"
        >
          <ArrowRight size={14} />
        </button>
      </div>
    </div>
  )
}
