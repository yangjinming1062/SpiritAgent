import type { ReactNode } from 'react'

import { useActionMenu } from '@/shared/hooks/use-anchored-menu'
import { Dots } from '@/shared/lib/icons'
import { cn } from '@/shared/lib/utils'

import { BTN_ICON, SURFACE_OVERLAY } from './palette'

export function OverflowMenu({
  label,
  children,
  className
}: {
  label: string
  children: ReactNode
  className?: string
}): React.JSX.Element {
  const { open, close, rootRef, trigger, menu } = useActionMenu()

  return (
    <div className={cn('relative', className)} ref={rootRef}>
      <button {...trigger} aria-label={label} className={BTN_ICON} type="button">
        <Dots aria-hidden="true" />
      </button>
      {open ? (
        <div
          aria-label={label}
          className={cn(
            'fixed inset-auto m-0 w-56 overflow-y-auto overscroll-contain rounded-xl p-1.5',
            SURFACE_OVERLAY
          )}
          {...menu}
          onClick={event => {
            if (event.target instanceof Element && event.target.closest('button:not(:disabled)')) {
              close()
            }
          }}
        >
          {children}
        </div>
      ) : null}
    </div>
  )
}

export function OverflowMenuAction({
  label,
  onClick,
  disabled,
  danger
}: {
  label: string
  onClick: () => void
  disabled?: boolean
  danger?: boolean
}): React.JSX.Element {
  return (
    <button
      className={cn(
        'flex w-full items-center rounded-lg px-2.5 py-1.5 text-left text-xs transition hover:bg-fill-hover disabled:pointer-events-none disabled:opacity-40',
        danger ? 'text-danger-fg' : 'text-body hover:text-strong'
      )}
      disabled={disabled}
      onClick={onClick}
      role="menuitem"
      tabIndex={-1}
      type="button"
    >
      {label}
    </button>
  )
}
