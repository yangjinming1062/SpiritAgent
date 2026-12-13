import { useStore } from '@nanostores/react'
import type React from 'react'

import { X } from '@/shared/lib/icons'
import { cn } from '@/shared/lib/utils'
import { $surfaceMaximized, controlWindow } from '@/shared/store/surfaces'
import { useStrings } from '@/shared/strings'

function ControlButton({
  children,
  danger = false,
  label,
  onClick
}: {
  children: React.ReactNode
  danger?: boolean
  label: string
  onClick: () => void
}): React.JSX.Element {
  return (
    <button
      aria-label={label}
      className={cn(
        'flex size-7 items-center justify-center rounded-lg text-muted transition-colors active:scale-95',
        danger ? 'hover:bg-rose-500/80 hover:text-white' : 'hover:bg-fill-hover hover:text-strong'
      )}
      onClick={onClick}
      title={label}
      type="button"
    >
      {children}
    </button>
  )
}

export function WindowControls(): React.JSX.Element {
  const { close, maximize, minimize, restore } = useStrings().common
  const maximized = useStore($surfaceMaximized)

  return (
    <div className="flex items-center gap-0.5 [-webkit-app-region:no-drag]">
      <ControlButton label={minimize} onClick={() => controlWindow('minimize')}>
        <span className="h-[1.5px] w-2.5 rounded-full bg-current" />
      </ControlButton>

      <ControlButton label={maximized ? restore : maximize} onClick={() => controlWindow('maximize')}>
        {maximized ? (
          <div className="relative size-2.5">
            <span className="absolute -top-0.5 -right-0.5 size-2 rounded-[1.5px] border border-current opacity-70" />
            <span className="absolute bottom-0 left-0 size-2 rounded-[1.5px] border border-current bg-transparent" />
          </div>
        ) : (
          <span className="size-2.5 rounded-[1.5px] border border-current" />
        )}
      </ControlButton>

      <ControlButton danger label={close} onClick={() => controlWindow('close')}>
        <X className="size-3.5" />
      </ControlButton>
    </div>
  )
}
