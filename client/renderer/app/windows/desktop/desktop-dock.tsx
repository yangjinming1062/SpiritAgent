import { useStore } from '@nanostores/react'
import type React from 'react'
import { useLayoutEffect, useRef } from 'react'

import { AccessibilityPermissionButton } from '@/features/character'
import { LayoutGrid } from '@/shared/lib/icons'
import { useInteractiveRegion } from '@/shared/lib/interactive-regions'
import { $presentation } from '@/shared/store/presentation'
import { useStrings } from '@/shared/strings'

import { DesktopDockItem } from './desktop-dock-item'
import { useDesktopDock } from './desktop-dock-state'
import styles from './desktop.module.css'

export function DesktopDock({
  menuEnabled,
  onContentWidthChange
}: {
  menuEnabled: boolean
  onContentWidthChange: (width: number) => void
}): React.JSX.Element {
  const t = useStrings().desktopShell
  const presentation = useStore($presentation)
  const dock = useDesktopDock()
  const allAppsRef = useRef<HTMLButtonElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const { dockRef, preview, state } = dock
  const revalidatePreview = preview.revalidate
  useInteractiveRegion('desktop-dock', dockRef)

  useLayoutEffect(() => {
    const content = contentRef.current
    const trigger = allAppsRef.current
    const bar = dockRef.current

    if (!content || !trigger || !bar) {
      return
    }

    const update = (): void => {
      revalidatePreview()
      const gap = Number.parseFloat(getComputedStyle(bar).columnGap) || 0
      const warning = bar.querySelector<HTMLElement>('[role="status"], [data-permission-request]')
      onContentWidthChange(
        trigger.getBoundingClientRect().width +
          gap +
          content.getBoundingClientRect().width +
          (warning ? warning.getBoundingClientRect().width + gap : 0)
      )
    }

    const observer = new ResizeObserver(update)
    observer.observe(content)
    observer.observe(trigger)
    observer.observe(bar)
    update()

    return () => observer.disconnect()
  }, [
    dockRef,
    onContentWidthChange,
    presentation.accessibility.granted,
    presentation.accessibility.requestable,
    revalidatePreview,
    state.runningStatus
  ])

  return (
    <nav
      aria-label={t.dock}
      className={styles.dock}
      data-dock-motion-group
      data-drop={dock.draggingOver}
      onDragLeave={event => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
          dock.setDraggingOver(false)
        }
      }}
      onDragOver={event => {
        event.preventDefault()
        dock.setDraggingOver(true)
      }}
      onDrop={event => {
        event.preventDefault()
        dock.setDraggingOver(false)
        const files = Array.from(event.dataTransfer.files)

        if (files.length) {
          dock.onDropFiles(files)
        }
      }}
      ref={dockRef}
      title={t.dockHint}
    >
      <button
        aria-controls={dock.picker?.kind === 'browse' ? 'desktop-apps-panel' : undefined}
        aria-expanded={dock.picker?.kind === 'browse'}
        aria-haspopup="dialog"
        aria-label={t.allApps}
        className={styles.allAppsButton}
        data-dock-motion
        disabled={!menuEnabled}
        onClick={event => {
          if (dock.picker?.kind === 'browse') {
            dock.closePicker(false)
          } else {
            dock.openPicker({ kind: 'browse' }, event.currentTarget)
          }
        }}
        onDrop={event => dock.dropAt(event)}
        ref={allAppsRef}
        title={t.allApps}
        type="button"
      >
        <span aria-hidden="true" className={styles.dockGlyph} data-dock-glyph>
          <LayoutGrid size={25} />
        </span>
      </button>
      <div
        className={styles.dockViewport}
        data-dock-viewport
        onScroll={() => {
          preview.dismiss()
          dock.closeMenu()
        }}
      >
        <div className={styles.dockItems} ref={contentRef}>
          <div
            aria-label={t.pinnedApps}
            className={styles.dockGroup}
            onDrop={event => {
              const before = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-entry-id]')).find(
                element => {
                  const rect = element.getBoundingClientRect()

                  return event.clientX < rect.left + rect.width / 2
                }
              )

              dock.dropAt(event, before?.dataset.entryId)
            }}
            role="group"
          >
            {state.entries.map(entry => (
              <DesktopDockItem dock={dock} entry={entry} key={entry.id} pinned />
            ))}
          </div>
        </div>
      </div>
      {state.pinnedError && (
        <span aria-label={t.pinnedUnreadable} className={styles.dockWarning} role="status" title={t.pinnedUnreadable}>
          !
        </span>
      )}
      {state.runningStatus === 'unavailable' &&
      !presentation.accessibility.granted &&
      presentation.accessibility.requestable ? (
        <AccessibilityPermissionButton className={styles.dockPermission} compact />
      ) : (
        state.runningStatus === 'unavailable' && (
          <span
            aria-label={t.runningUnavailable}
            className={styles.dockWarning}
            role="status"
            title={`${t.runningUnavailable}${state.runningError ? ` · ${state.runningError}` : ''}`}
          >
            !
          </span>
        )
      )}
    </nav>
  )
}
