import { useId, useLayoutEffect, useState } from 'react'

import { useButtonPopup } from '@/shared/hooks/use-anchored-menu'
import { ChevronDown } from '@/shared/lib/icons'
import { cn } from '@/shared/lib/utils'

import { SURFACE_OVERLAY } from './palette'

export function PanelSelect<T extends string>({
  value,
  options,
  onChange,
  onReselect,
  disabled = false,
  widthClass = 'w-36',
  ariaLabel
}: {
  value: T
  options: ReadonlyArray<{ value: T; label: string }>
  onChange: (next: T) => void
  onReselect?: (value: T) => void
  disabled?: boolean
  widthClass?: string
  ariaLabel?: string
}): React.JSX.Element {
  const {
    open,
    setExpanded: setOpen,
    close,
    rootRef,
    triggerRef,
    menuRef: listRef
  } = useButtonPopup(!disabled && options.length > 0)

  const [activeIndex, setActiveIndex] = useState(0)
  const listId = useId()

  const selected = options.find(o => o.value === value)

  useLayoutEffect(() => {
    if (open) {
      listRef.current?.focus({ preventScroll: true })
    }
  }, [open, listRef])

  useLayoutEffect(() => {
    const list = listRef.current

    if (!open || !list) {
      return
    }

    const index = Math.min(activeIndex, options.length - 1)

    if (index !== activeIndex) {
      setActiveIndex(index)
    }

    const option = list.children[index] as HTMLElement | undefined

    if (option) {
      if (option.offsetTop < list.scrollTop) {
        list.scrollTo({ top: option.offsetTop })
      } else if (option.offsetTop + option.offsetHeight > list.scrollTop + list.clientHeight) {
        list.scrollTo({ top: option.offsetTop + option.offsetHeight - list.clientHeight })
      }
    }
  }, [activeIndex, open, options.length, listRef])

  const commit = (index: number): void => {
    const option = options[index]

    if (!open || !option) {
      return
    }

    // 重选仍可触发显式操作；值未变化时不报告变更。
    if (option.value !== value) {
      onChange(option.value)
    } else {
      onReselect?.(option.value)
    }

    close()
  }

  const openList = (): void => {
    if (options.length === 0) {
      return
    }

    setActiveIndex(
      Math.max(
        0,
        options.findIndex(o => o.value === value)
      )
    )
    setOpen(true)
  }

  const onListKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key === 'Tab') {
      close()

      return
    }

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIndex(i => (i + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length)
    } else if (e.key === 'Home') {
      e.preventDefault()
      setActiveIndex(0)
    } else if (e.key === 'End') {
      e.preventDefault()
      setActiveIndex(options.length - 1)
    } else if (e.key === 'Enter' || e.key === ' ') {
      // 阻止默认：焦点回到触发钮后，按键的 click 激活不能把列表再打开。
      e.preventDefault()
      commit(activeIndex)
    }
  }

  return (
    <div className={cn('relative', widthClass)} ref={rootRef}>
      <button
        aria-controls={open ? listId : undefined}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        className="flex h-8 w-full items-center justify-between gap-2 rounded-lg border border-line-standard bg-fill-faint px-3 text-xs text-strong transition hover:bg-fill-hover disabled:pointer-events-none disabled:opacity-40"
        disabled={disabled}
        onClick={() => (open ? setOpen(false) : openList())}
        onKeyDown={e => {
          if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault()
            openList()
          }
        }}
        ref={triggerRef}
        type="button"
      >
        <span className="truncate">{selected?.label ?? value}</span>
        <ChevronDown className={cn('size-3.5 shrink-0 text-faint transition-transform', open && 'rotate-180')} />
      </button>
      {open && (
        <div
          aria-activedescendant={`${listId}-opt-${activeIndex}`}
          aria-label={ariaLabel}
          className={cn(
            'fixed inset-auto m-0 overflow-y-auto overscroll-contain rounded-xl p-1 outline-none',
            SURFACE_OVERLAY
          )}
          id={listId}
          onKeyDown={onListKeyDown}
          popover="manual"
          ref={listRef}
          role="listbox"
          tabIndex={-1}
        >
          {options.map((o, index) => (
            <button
              aria-selected={o.value === value}
              className={cn(
                'flex h-7 w-full items-center rounded-lg px-2.5 text-left text-xs transition',
                o.value === value ? 'bg-accent-soft font-medium text-accent' : 'text-muted',
                index === activeIndex && o.value !== value && 'bg-fill-hover text-strong'
              )}
              id={`${listId}-opt-${index}`}
              key={o.value}
              onClick={() => commit(index)}
              onMouseMove={() => setActiveIndex(index)}
              role="option"
              tabIndex={-1}
              type="button"
            >
              <span className="truncate">{o.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
