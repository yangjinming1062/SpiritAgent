import type React from 'react'

import { selectByArrow } from '@/shared/lib/focus-cycle'
import type { IconComponent } from '@/shared/lib/icons'
import { cn } from '@/shared/lib/utils'

export function CapsuleTabs<T extends string>({
  ariaLabel,
  disabled = false,
  onChange,
  options,
  size = 'md',
  value,
  variant = 'capsule'
}: {
  ariaLabel?: string
  disabled?: boolean
  onChange: (next: T) => void
  options: ReadonlyArray<{ value: T; label: string; icon?: IconComponent }>
  size?: 'md' | 'sm'
  value: T
  variant?: 'capsule' | 'segmented'
}): React.JSX.Element {
  const segmented = variant === 'segmented'

  return (
    <div
      aria-label={ariaLabel}
      className={cn(
        'liquid-glass-pill rounded-full',
        segmented ? 'flex gap-0.5 p-0.5' : 'inline-flex max-w-full items-center gap-1 overflow-x-auto p-1',
        disabled && 'pointer-events-none opacity-40'
      )}
      role="tablist"
    >
      {options.map(option => {
        const active = option.value === value
        const Icon = option.icon

        return (
          <button
            aria-selected={active}
            className={cn(
              'sa-panel-tab group rounded-full transition select-none',
              segmented
                ? 'flex-1 px-3 py-1.5 text-[12px] whitespace-nowrap'
                : cn(
                    'inline-flex shrink-0 items-center justify-center gap-1.5 transition-all duration-200',
                    size === 'sm' ? 'px-3 py-1 text-[12px]' : 'px-3.5 py-1.5 text-[13px]'
                  ),
              active ? 'liquid-glass-tab-active font-medium text-strong' : 'font-normal text-muted hover:text-strong',
              disabled && 'cursor-not-allowed opacity-40'
            )}
            disabled={disabled}
            key={option.value}
            onClick={() => onChange(option.value)}
            onKeyDown={selectByArrow}
            role="tab"
            tabIndex={active ? 0 : -1}
            type="button"
          >
            {Icon && (
              <Icon
                className={cn(
                  'shrink-0 transition-colors',
                  size === 'sm' ? 'size-3.5' : 'size-4',
                  active
                    ? 'text-accent drop-shadow-[0_0_6px_var(--ui-accent-soft)]'
                    : 'text-muted group-hover:text-strong'
                )}
              />
            )}
            <span>{option.label}</span>
          </button>
        )
      })}
    </div>
  )
}
