import { type ReactNode, type RefObject, useEffect, useId, useRef } from 'react'
import { createPortal } from 'react-dom'

import { usePanelActivity } from '@/shared/context/panel-activity'
import { useDialogFocus } from '@/shared/hooks/use-dialog-focus'
import { useEscapeKey } from '@/shared/hooks/use-escape-key'
import { X } from '@/shared/lib/icons'
import { probeInteractiveRegions, useInteractiveRegion } from '@/shared/lib/interactive-regions'
import { useStrings } from '@/shared/strings'

export interface PreviewDialogProps {
  children?: ReactNode
  containerRef?: RefObject<HTMLElement | null>
  onClose: () => void
  windowId?: number
  name?: string
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>
}

export function PreviewDialog({ children, containerRef, onClose, windowId, name, onKeyDown }: PreviewDialogProps) {
  const overlay = useRef<HTMLDivElement>(null)
  const active = usePanelActivity()
  const labels = useStrings().ui.lightbox
  const id = useId()

  useInteractiveRegion(id, overlay, el => (active ? el.getBoundingClientRect() : null), undefined, windowId)
  useDialogFocus(overlay, { scope: 'window' })
  useEscapeKey(onClose)
  useEffect(() => {
    probeInteractiveRegions(windowId)
  }, [active, windowId])

  return createPortal(
    <div
      aria-label={name || labels.preview}
      aria-modal="true"
      className={`${containerRef ? 'absolute' : 'fixed'} inset-0 z-[100] flex flex-col items-center justify-center overflow-hidden bg-neutral-950 text-white [--ui-focus-line:white] [-webkit-app-region:no-drag]`}
      onClick={event => {
        event.stopPropagation()

        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
      onKeyDown={onKeyDown}
      ref={overlay}
      role="dialog"
      style={{ display: active ? undefined : 'none', pointerEvents: 'auto', containerType: 'size' }}
    >
      <div className="flex h-11 w-full shrink-0 items-center justify-between gap-3 px-2 pl-4 text-sm text-white/85">
        <span className="truncate">{name || labels.preview}</span>
        <button
          aria-label={labels.closePreview}
          className="grid size-9 shrink-0 place-items-center rounded-full border border-white/20 bg-black/60 text-white backdrop-blur-md transition hover:bg-black/80"
          onClick={onClose}
          title={labels.closePreview}
          type="button"
        >
          <X size={18} />
        </button>
      </div>
      {children}
    </div>,
    containerRef?.current ?? document.body
  )
}
