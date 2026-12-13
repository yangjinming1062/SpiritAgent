import { useEffect } from 'react'
import { createPortal } from 'react-dom'

import { usePointMenu } from '@/shared/hooks/use-anchored-menu'
import { useDismissOnOutside } from '@/shared/hooks/use-dismiss-on-outside'
import { moveMenuFocus } from '@/shared/lib/focus-cycle'
import { Check, type IconComponent } from '@/shared/lib/icons'
import { useInteractiveRegion } from '@/shared/lib/interactive-regions'
import { cn } from '@/shared/lib/utils'
import { SURFACE_OVERLAY } from '@/ui/palette'

export interface MessageContextMenuItem {
  checked?: boolean
  disabled?: boolean
  icon: IconComponent
  label: string
  onSelect(): void
}

interface MessageContextMenuProps {
  id: string
  items: MessageContextMenuItem[]
  label: string
  onClose(restoreFocus?: boolean): void
  position: { x: number; y: number }
}

export function isContextMenuKey(event: React.KeyboardEvent): boolean {
  return event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')
}

export function MessageContextMenu({
  id,
  items,
  label,
  onClose,
  position
}: MessageContextMenuProps): React.JSX.Element {
  const menuRef = usePointMenu(position)
  useInteractiveRegion(id, menuRef)
  useDismissOnOutside(menuRef, true, onClose)

  useEffect(() => {
    const dismiss = (): void => onClose()

    const dismissOnScroll = (event: Event): void => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) {
        return
      }

      onClose()
    }

    window.addEventListener('blur', dismiss)
    window.addEventListener('resize', dismiss)
    window.addEventListener('scroll', dismissOnScroll, true)

    return () => {
      window.removeEventListener('blur', dismiss)
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('scroll', dismissOnScroll, true)
    }
  }, [menuRef, onClose])

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    event.stopPropagation()

    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') {
        event.preventDefault()
      }

      onClose(true)

      return
    }

    moveMenuFocus(event)
  }

  return createPortal(
    <div
      aria-label={label}
      className={cn(
        'fixed z-[100] min-w-[min(11rem,calc(100vw-1rem))] max-w-[calc(100vw-1rem)] max-h-[calc(100vh-1rem)] overflow-y-auto rounded-xl p-1.5 text-xs text-strong select-none [-webkit-app-region:no-drag]',
        SURFACE_OVERLAY
      )}
      id={id}
      onContextMenu={event => {
        event.preventDefault()
        event.stopPropagation()
      }}
      onKeyDown={handleKeyDown}
      onPointerDown={event => event.stopPropagation()}
      ref={menuRef}
      role="menu"
    >
      {items.map(({ checked, disabled, icon: Icon, label: itemLabel, onSelect }, index) => (
        <button
          aria-checked={checked}
          className={cn(
            'flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-body transition hover:bg-fill-hover hover:text-strong focus:bg-fill-hover focus:text-strong focus:outline-none disabled:cursor-default disabled:opacity-40',
            checked !== undefined && 'mt-1 border-t border-line-hairline'
          )}
          disabled={disabled}
          key={index}
          onClick={event => {
            event.stopPropagation()
            onClose(true)
            onSelect()
          }}
          role={checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
          tabIndex={-1}
          type="button"
        >
          <Icon className="size-4 shrink-0 text-muted" />
          <span className="min-w-0 flex-1">{itemLabel}</span>
          {checked ? <Check aria-hidden="true" className="size-3.5 shrink-0 text-accent" /> : null}
        </button>
      ))}
    </div>,
    document.body
  )
}
