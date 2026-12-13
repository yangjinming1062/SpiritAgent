import { useLayoutEffect } from 'react'

import { useAnchoredMenu } from '@/shared/hooks/use-anchored-menu'
import { Terminal } from '@/shared/lib/icons'
import { fetchSlashCommandMeta, type SlashCommandMeta } from '@/shared/lib/slash-commands'
import { cn } from '@/shared/lib/utils'
import { useStrings } from '@/shared/strings'
import { BTN_SUBTLE } from '@/ui'

interface SlashCommandPopoverProps {
  id: string
  items: readonly SlashCommandMeta[]
  state: 'ready' | 'loading' | 'error'
  highlightedIndex: number
  onSelect: (cmd: SlashCommandMeta) => void
  onHighlight: (index: number) => void
}

export function SlashCommandPopover({
  id,
  items,
  state,
  highlightedIndex,
  onSelect,
  onHighlight
}: SlashCommandPopoverProps) {
  const dict = useStrings()
  const t = dict.chat.slash
  const menu = useAnchoredMenu(true)
  const selected = items[highlightedIndex]?.name

  useLayoutEffect(() => {
    menu.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
  }, [selected, menu])

  return (
    <div
      aria-label={t.popoverTitle}
      className="fixed inset-auto m-0 w-0 overflow-y-auto overscroll-contain rounded-xl border border-line-standard bg-surface-card p-1 shadow-2xl backdrop-blur-md"
      id={id}
      onMouseDown={event => event.preventDefault()}
      popover="manual"
      ref={menu}
      role={items.length ? 'listbox' : 'status'}
    >
      {items.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 px-2 py-1 text-xs text-body">
          {state === 'error' ? (
            <>
              {t.loadFailed}
              <button className={BTN_SUBTLE} onClick={() => void fetchSlashCommandMeta()} type="button">
                {dict.common.retry}
              </button>
            </>
          ) : state === 'loading' ? (
            dict.common.loading
          ) : (
            t.empty
          )}
        </div>
      ) : null}
      {items.map((item, idx) => {
        const highlighted = idx === highlightedIndex

        return (
          <button
            aria-selected={highlighted}
            className={cn(
              'flex w-full items-start gap-2 rounded-lg px-2 py-2 text-left transition',
              highlighted ? 'bg-fill-hover text-strong' : 'text-body hover:bg-fill-hover'
            )}
            id={`${id}-${idx}`}
            key={item.name}
            onClick={() => onSelect(item)}
            onMouseMove={() => onHighlight(idx)}
            role="option"
            tabIndex={-1}
            type="button"
          >
            <Terminal
              aria-hidden="true"
              className={cn('mt-0.5 size-3.5 shrink-0', highlighted ? 'text-accent' : 'text-faint')}
            />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex flex-wrap items-baseline gap-x-1.5 wrap-anywhere">
                <span className="font-mono text-xs font-semibold">/{item.name}</span>
                {item.aliases.length > 0 && (
                  <span className="text-[11px] text-muted">/{item.aliases.join(' · /')}</span>
                )}
                {item.requires_confirmation && (
                  <span className="ml-auto text-[11px] text-warning">{t.popoverConfirm}</span>
                )}
              </span>
              <span className="truncate text-xs text-muted" title={item.description}>
                {item.description}
              </span>
            </span>
          </button>
        )
      })}
    </div>
  )
}
