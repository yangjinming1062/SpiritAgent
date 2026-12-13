import { cn } from '@/shared/lib/utils'

import { BTN_GHOST } from './palette'

export function ErrorBanner({
  message,
  detail,
  onRetry,
  retryLabel,
  tone = 'warning',
  variant = 'inline',
  className
}: {
  message: string
  detail?: string
  onRetry?: () => void
  retryLabel?: string
  tone?: 'warning' | 'danger'
  variant?: 'inline' | 'bar'
  className?: string
}): React.JSX.Element | null {
  if (!message) {
    return null
  }

  return (
    <div
      className={cn(
        variant === 'bar'
          ? 'flex items-center gap-3 border-b border-line-hairline bg-[var(--ui-app-bg)] px-4 py-2.5 text-xs text-muted'
          : 'flex flex-wrap items-center gap-2',
        className
      )}
      role="alert"
    >
      <div className="min-w-0 text-xs leading-relaxed [overflow-wrap:anywhere]">
        <p className={tone === 'danger' ? 'text-danger-fg' : 'text-warning'}>{message}</p>
        {detail && detail !== message && (
          <p className="max-h-[5lh] overflow-y-auto text-muted scrollbar-thin">{detail}</p>
        )}
      </div>
      {onRetry && retryLabel ? (
        <button className={cn(BTN_GHOST, 'shrink-0')} onClick={onRetry} type="button">
          {retryLabel}
        </button>
      ) : null}
    </div>
  )
}
