import type React from 'react'

import type {
  AvatarOrbitAction,
  AvatarOrbitFrame,
  AvatarOrbitPoint,
  AvatarOrbitView
} from '@client-shared/desktop-avatar-orbit'

import styles from './desktop.module.css'

export function DesktopAvatarOrbitEntries({
  layout,
  view,
  origin,
  surface,
  onAction,
  onFocus
}: Pick<AvatarOrbitFrame, 'layout' | 'view'> & {
  origin: AvatarOrbitPoint
  surface: 'popup' | 'keyboard' | 'fallback'
  onAction: (action: AvatarOrbitAction) => void
  onFocus?: (focus: AvatarOrbitView['focused']) => void
}): React.JSX.Element {
  const menu = layout.slots.find(slot => slot.app === view.menu)
  const focusApp = view.focused === 'close-window' ? null : view.focused
  const hint = !menu && layout.slots.find(slot => slot.app === (view.hovered ?? focusApp))
  const popup = surface === 'popup'

  return (
    <div
      aria-hidden={popup || undefined}
      className={styles.orbitEntries}
      data-surface={surface}
      style={{ '--desktop-icon-size': `${layout.slots[0].button.width}px` } as React.CSSProperties}
    >
      <nav aria-label={view.listLabel}>
        {layout.slots.map(({ app, button }, index) => {
          const entry = view.entries[app]

          return (
            <button
              aria-current={entry.current ? 'page' : undefined}
              aria-label={entry.label}
              className={styles.orbitItem}
              data-current={entry.current}
              data-focused={view.focused === app}
              data-hovered={view.hovered === app}
              data-minimized={entry.minimized}
              data-orbit-app={app}
              key={app}
              onClick={event => {
                if (!popup || event.nativeEvent.isTrusted) {
                  onAction({ kind: 'activate', app })
                }
              }}
              onContextMenu={event => {
                event.preventDefault()

                if (entry.running && (!popup || event.nativeEvent.isTrusted)) {
                  onAction({ kind: 'context-menu', app })
                }
              }}
              onFocus={
                onFocus ? event => onFocus(event.currentTarget.matches(':focus-visible') ? app : null) : undefined
              }
              onKeyDown={event => {
                if (entry.running && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
                  event.preventDefault()
                  onAction({ kind: 'context-menu', app })
                }
              }}
              onMouseDown={popup ? event => event.preventDefault() : undefined}
              style={{
                height: button.height,
                width: button.width,
                left: button.x - origin.x,
                top: button.y - origin.y,
                animationDelay: `${index * 20}ms`
              }}
              tabIndex={popup ? -1 : undefined}
              type="button"
            >
              <span aria-hidden="true" className={styles.dockGlyph} data-dock-glyph>
                <img alt="" draggable={false} src={`${import.meta.env.BASE_URL}desktop/${app}.svg`} />
                {entry.unread && <span className={styles.productUnread} />}
              </span>
              {entry.running && <i aria-hidden="true" className={styles.runningDot} />}
            </button>
          )
        })}
      </nav>
      {hint && (
        <span
          className={styles.productTooltip}
          role="tooltip"
          style={{ left: hint.hint.x - origin.x, top: hint.hint.y - origin.y }}
        >
          {view.entries[hint.app].title}
        </span>
      )}
      {menu && (
        <div
          aria-label={view.entries[menu.app].title}
          className={`${styles.dockMenu} ${styles.productMenu}`}
          role="menu"
          style={{
            height: menu.menu.height,
            width: menu.menu.width,
            left: menu.menu.x - origin.x,
            top: menu.menu.y - origin.y
          }}
        >
          <button
            data-focused={view.focused === 'close-window'}
            onClick={event => {
              if (!popup || event.nativeEvent.isTrusted) {
                onAction({ kind: 'close-window', app: menu.app })
              }
            }}
            onFocus={
              onFocus
                ? event => onFocus(event.currentTarget.matches(':focus-visible') ? 'close-window' : null)
                : undefined
            }
            onMouseDown={popup ? event => event.preventDefault() : undefined}
            role="menuitem"
            tabIndex={popup ? -1 : undefined}
            type="button"
          >
            {view.closeLabel}
          </button>
        </div>
      )}
    </div>
  )
}
