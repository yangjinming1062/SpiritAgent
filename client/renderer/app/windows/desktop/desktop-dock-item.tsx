import type React from 'react'

import { Monitor } from '@/shared/lib/icons'
import { desktopPlatform } from '@/shared/platform/desktop'
import { useStrings } from '@/shared/strings'

import type { DesktopDockController, DockEntry } from './desktop-dock-state'
import styles from './desktop.module.css'

export function DesktopDockItem({
  dock,
  entry,
  pinned
}: {
  dock: DesktopDockController
  entry: DockEntry
  pinned: boolean
}): React.JSX.Element {
  const t = useStrings().desktopShell
  const isWindows = desktopPlatform() === 'win32'
  const label = `${entry.name}${entry.running ? ` · ${t.running} (${entry.windows.length})` : ''}`

  return (
    <div className={styles.dockItem} data-entry-id={entry.id}>
      <button
        aria-label={label}
        className={styles.appIcon}
        data-dock-motion
        data-unavailable={entry.status !== 'ready' && !entry.running}
        disabled={dock.busy}
        draggable={pinned || (dock.dragEnabled && entry.canPin)}
        onClick={() => dock.activate(entry)}
        onContextMenu={event => {
          event.preventDefault()
          dock.openMenu({ id: entry.id, pinned }, event.currentTarget)
        }}
        onDragEnd={dock.dragEnd}
        onDragStart={event => dock.dragStart(entry, pinned, event)}
        onKeyDown={event => {
          if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
            event.preventDefault()
            dock.openMenu({ id: entry.id, pinned }, event.currentTarget, true)
          }
        }}
        onPointerEnter={event => {
          if (event.pointerType === 'mouse' && event.buttons === 0) {
            dock.preview.enter(entry.id, event.currentTarget, entry.windows.length > 0)
          }
        }}
        onPointerLeave={dock.preview.leave}
        title={
          isWindows && entry.running && dock.state.runningStatus === 'ready'
            ? ''
            : entry.status === 'loading'
              ? `${entry.name} · ${t.pickLoading}`
              : entry.status === 'ready' || entry.running
                ? label
                : `${entry.name} · ${entry.error || t.missing}`
        }
        type="button"
      >
        <span aria-hidden="true" className={styles.dockGlyph} data-dock-glyph>
          {entry.icon ? <img alt="" draggable={false} src={entry.icon} /> : <Monitor size={26} />}
        </span>
        {entry.running && <i aria-hidden="true" className={styles.runningDot} />}
      </button>
    </div>
  )
}
