import { type ReactNode, useEffect, useRef, useState } from 'react'

import { quoteKey } from '../shared/chat-quotes'
import type { QuoteTarget } from '../shared/protocol'

export function QuoteUnit({
  target,
  select,
  inboxPosition,
  children
}: {
  target: QuoteTarget
  select?: (target: QuoteTarget) => void
  inboxPosition?: string
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const cancel = () => clearTimeout(timer.current)
  useEffect(() => cancel, [])
  useEffect(() => {
    if (!open) {
      return
    }
    const dismiss = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [open])
  return (
    <div
      className="remote-quote-unit"
      data-inbox-position={inboxPosition}
      data-quote-key={quoteKey(target)}
      data-quote-message={target.message_id}
      onContextMenu={
        select
          ? event => {
              event.preventDefault()
              setOpen(true)
            }
          : undefined
      }
      onKeyDown={event => {
        if (event.key === 'Escape') {
          setOpen(false)
        }
      }}
      onPointerCancel={cancel}
      onPointerDown={
        select
          ? event => {
              if (event.pointerType === 'touch') {
                cancel()
                timer.current = setTimeout(() => setOpen(true), 520)
              }
            }
          : undefined
      }
      onPointerMove={cancel}
      onPointerUp={cancel}
      ref={ref}
    >
      {children}
      {select && (
        <button
          aria-expanded={open}
          aria-label="消息操作"
          className="remote-quote-more"
          onClick={() => setOpen(!open)}
          type="button"
        >
          ···
        </button>
      )}
      {select && open && (
        <button
          className="remote-quote-choice"
          onClick={() => {
            setOpen(false)
            select(target)
          }}
          type="button"
        >
          引用
        </button>
      )}
    </div>
  )
}
