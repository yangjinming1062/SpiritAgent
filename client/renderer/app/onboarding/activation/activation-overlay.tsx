import { useStore } from '@nanostores/react'
import { type FormEvent, useId, useRef, useState } from 'react'

import { useDialogFocus } from '@/shared/hooks/use-dialog-focus'
import { useEscapeKey } from '@/shared/hooks/use-escape-key'
import { Eye, EyeOff, Sparkles, X } from '@/shared/lib/icons'
import { useInteractiveRegion } from '@/shared/lib/interactive-regions'
import { failureText } from '@/shared/lib/ipc-error'
import { log } from '@/shared/lib/log'
import { cn } from '@/shared/lib/utils'
import { $auth, activate } from '@/shared/store/auth'
import { useStrings } from '@/shared/strings'
import { BTN_ICON, BTN_PRIMARY, BTN_SUBTLE, INPUT_CLASS, Spinner, SURFACE_OVERLAY } from '@/ui'

export function ActivationOverlay({ onClose }: { onClose: () => void }): React.JSX.Element {
  const auth = useStore($auth)
  const dict = useStrings()
  const t = dict.activation
  const [code, setCode] = useState('')
  const [visible, setVisible] = useState(false)
  const titleId = useId()
  const errorId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<null | string>(auth.kind === 'unauthenticated' ? (auth.error ?? null) : null)
  const formRef = useRef<HTMLFormElement>(null)

  // 只让卡片接收鼠标；桌面其他位置继续穿透到下方窗口，且不因点击背景关闭。
  useInteractiveRegion('activation', formRef)
  useDialogFocus(formRef, { scope: 'window' })

  useEscapeKey(onClose, { capture: false, stopPropagation: false, busy })

  const addAccount = auth.kind === 'authenticated'
  const trimmed = code.trim()

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault()

    if (!trimmed || busy) {
      return
    }

    setVisible(false)
    setBusy(true)
    setError(null)

    try {
      await activate({ code: trimmed })
      onClose()
    } catch (caught) {
      log.warn('activation', 'Activation failed')
      setError(failureText(caught, t.failed))
      inputRef.current?.focus()
      inputRef.current?.select()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="pointer-events-none fixed inset-0 z-[1200] flex items-center justify-center p-6">
      <form
        aria-busy={busy}
        aria-labelledby={titleId}
        aria-modal="true"
        className={`pointer-events-auto relative max-h-full w-full max-w-md overflow-y-auto rounded-2xl p-6 text-strong ${SURFACE_OVERLAY}`}
        onSubmit={onSubmit}
        ref={formRef}
        role="dialog"
      >
        <div className="mb-5 flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-line-standard bg-fill-faint text-accent">
              <Sparkles className="size-5" />
            </div>
            <div>
              <h2 className="text-lg font-semibold tracking-tight" id={titleId}>
                {addAccount ? t.addTitle : t.title(dict.brand.name)}
              </h2>
              <p className="text-sm text-faint">{addAccount ? t.addSubtitle : t.subtitle}</p>
            </div>
          </div>
          <button aria-label={t.close} className={BTN_ICON} disabled={busy} onClick={onClose} type="button">
            <X />
          </button>
        </div>

        <div className="relative">
          <input
            aria-describedby={error ? errorId : undefined}
            aria-invalid={Boolean(error)}
            aria-label={t.code}
            autoComplete="off"
            className={cn(INPUT_CLASS, 'h-11 pr-11 text-sm')}
            data-initial-focus
            onChange={e => {
              setCode(e.target.value)
              setError(null)
            }}
            onKeyDown={e => {
              if (e.key === 'Enter' && e.nativeEvent.isComposing) {
                e.preventDefault()
              }
            }}
            placeholder={t.placeholder}
            readOnly={busy}
            ref={inputRef}
            spellCheck={false}
            type={visible ? 'text' : 'password'}
            value={code}
          />
          <button
            aria-label={visible ? t.hideCode : t.showCode}
            className={cn(BTN_ICON, 'absolute right-1.5 top-1/2 size-8 -translate-y-1/2')}
            disabled={!code || busy}
            onClick={() => setVisible(value => !value)}
            type="button"
          >
            {visible ? <EyeOff /> : <Eye />}
          </button>
        </div>
        {error && (
          <div className="mt-3 break-words text-sm text-danger-fg" id={errorId} role="alert">
            {error}
          </div>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <button className={BTN_SUBTLE} disabled={busy} onClick={onClose} type="button">
            {t.cancel}
          </button>
          <button className={cn(BTN_PRIMARY, 'gap-2')} disabled={!trimmed || busy} type="submit">
            {busy ? <Spinner /> : null}
            {busy ? t.submitBusy : t.submit}
          </button>
        </div>
      </form>
    </div>
  )
}
