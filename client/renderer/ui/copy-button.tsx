import { useClipboard } from '@/shared/hooks/use-clipboard'
import { triggerHaptic } from '@/shared/lib/haptics'
import { Check, Copy, X } from '@/shared/lib/icons'
import { cn } from '@/shared/lib/utils'
import { notifyError } from '@/shared/store/notifications'
import { useStrings } from '@/shared/strings'

export function CopyButton({
  className,
  label,
  onError,
  text,
  variant = 'icon'
}: {
  className?: string
  /** 复制动作的文案。 */
  label: string
  onError?: (error: unknown) => void
  text: string
  variant?: 'icon' | 'text'
}): React.JSX.Element {
  const t = useStrings()
  const { status, copy } = useClipboard()
  const copied = status === 'copied'
  const failed = status === 'failed'

  const onClick = async (): Promise<void> => {
    try {
      await copy(text)
      triggerHaptic('selection')
    } catch (error) {
      notifyError(error, t.common.copyFailed)
      onError?.(error)
    }
  }

  const Icon = copied ? Check : failed ? X : Copy

  if (variant === 'icon') {
    return (
      <button
        aria-label={copied ? t.common.copied : failed ? t.common.copyFailed : label}
        className={className}
        onClick={() => void onClick()}
        title={copied ? t.common.copied : failed ? t.common.copyFailed : label}
        type="button"
      >
        <Icon className={cn('size-3.5', copied && 'text-success')} />
      </button>
    )
  }

  return (
    <button className={className} onClick={() => void onClick()} type="button">
      <Icon className="size-3" />
      {copied ? t.common.copied : failed ? t.common.copyFailed : label}
    </button>
  )
}
