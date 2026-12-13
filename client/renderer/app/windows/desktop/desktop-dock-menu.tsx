import type React from 'react'

import { moveMenuFocus } from '@/shared/lib/focus-cycle'
import { X } from '@/shared/lib/icons'
import { desktopPlatform } from '@/shared/platform/desktop'
import { useStrings } from '@/shared/strings'

import type { DesktopDockController } from './desktop-dock-state'
import styles from './desktop.module.css'

export function DesktopDockMenu({
  dock,
  menuRef
}: {
  dock: DesktopDockController
  menuRef: React.RefObject<HTMLDivElement | null>
}): React.JSX.Element | null {
  const t = useStrings().desktopShell
  const { menu, menuEntry, menuTasks } = dock

  if (!menu || !menuEntry) {
    return null
  }

  const visibleMenuTasks = menuTasks?.entryId === menu.id ? menuTasks.tasks : []

  return (
    <div
      className={styles.dockMenu}
      onKeyDown={moveMenuFocus}
      onPointerDown={event => event.stopPropagation()}
      ref={menuRef}
      role="menu"
      style={{ left: menu.x, bottom: `max(${menu.bottom}px, var(--desktop-popup-bottom))` }}
    >
      {visibleMenuTasks.length > 0 && (
        <>
          <div className={styles.dockMenuHeading} role="presentation">
            {t.tasks}
          </div>
          {visibleMenuTasks.map(task => (
            <button
              disabled={dock.busy}
              key={task.id}
              onClick={() => dock.activateTask(menu.id, task.id)}
              role="menuitem"
              title={task.description || task.title}
              type="button"
            >
              <span className={styles.dockMenuItem}>
                {task.icon ? <img alt="" draggable={false} src={task.icon} /> : null}
                <span>{task.title}</span>
              </span>
            </button>
          ))}
          <div className={styles.dockMenuSeparator} role="separator" />
        </>
      )}
      {desktopPlatform() === 'win32' && menuEntry.status === 'ready' && (menu.pinned || menuEntry.canPin) && (
        <button
          disabled={dock.busy}
          onClick={() => dock.launch(menuEntry.id)}
          role="menuitem"
          title={t.openApp}
          type="button"
        >
          <span className={styles.dockMenuItem}>
            {menuEntry.icon ? <img alt="" draggable={false} src={menuEntry.icon} /> : null}
            <span>{menuEntry.name}</span>
          </span>
        </button>
      )}
      {menuEntry.windows.map(runningWindow => (
        <div className={styles.dockWindowRow} key={runningWindow.id}>
          <button
            className={styles.dockWindowActivate}
            disabled={dock.busy || !dock.accessibilityGranted}
            onClick={() => dock.activateWindow(menuEntry.id, runningWindow.id)}
            role="menuitem"
            title={dock.accessibilityGranted ? runningWindow.title : t.accessibilityDescription}
            type="button"
          >
            <span className={styles.dockWindowTitle}>{runningWindow.title}</span>
            {runningWindow.minimized && <span className={styles.dockWindowState}>{t.minimizedWindow}</span>}
          </button>
          {menuEntry.windows.length > 1 && (
            <button
              aria-label={`${t.closeWindow} · ${runningWindow.title}`}
              className={styles.dockWindowClose}
              disabled={dock.busy || !dock.accessibilityGranted}
              onClick={() => dock.closeWindows(menuEntry, [runningWindow.id])}
              role="menuitem"
              title={dock.accessibilityGranted ? t.closeWindow : t.accessibilityDescription}
              type="button"
            >
              <X size={15} />
            </button>
          )}
        </div>
      ))}
      {menuEntry.windows.length > 0 && (
        <button
          disabled={dock.busy || !dock.accessibilityGranted}
          onClick={() =>
            dock.closeWindows(
              menuEntry,
              menuEntry.windows.map(item => item.id)
            )
          }
          role="menuitem"
          title={dock.accessibilityGranted ? undefined : t.accessibilityDescription}
          type="button"
        >
          {menuEntry.windows.length > 1 ? t.closeAllWindows : t.closeWindow}
        </button>
      )}
      {menu.pinned && (menuEntry.status === 'missing' || menuEntry.status === 'invalid') && (
        <button
          disabled={dock.busy}
          onClick={event =>
            dock.openPicker(
              { entryId: menuEntry.id, kind: 'repair', name: menuEntry.name },
              dock.triggerRef.current ?? event.currentTarget
            )
          }
          role="menuitem"
          type="button"
        >
          {t.repairApp}
        </button>
      )}
      {menu.pinned ? (
        <button disabled={dock.busy} onClick={() => dock.unpin(menuEntry.id)} role="menuitem" type="button">
          {t.unpinApp}
        </button>
      ) : (
        <button
          disabled={dock.busy || !menuEntry.canPin || !dock.accessibilityGranted}
          onClick={() => dock.pin(menuEntry.id)}
          role="menuitem"
          title={!dock.accessibilityGranted ? t.accessibilityDescription : menuEntry.canPin ? t.pinApp : t.cannotPin}
          type="button"
        >
          {t.pinApp}
        </button>
      )}
    </div>
  )
}
