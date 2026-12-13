import { Fragment, type KeyboardEvent, useEffect, useState } from 'react'

import { usePanelActivity } from '@/shared/context/panel-activity'
import { AlertCircle, Check, Pencil, RefreshCw, X } from '@/shared/lib/icons'
import { cn } from '@/shared/lib/utils'
import { useStrings } from '@/shared/strings'

import { BTN_GHOST, BTN_ICON } from './palette'

interface ShortcutRecorderProps {
  label: string
  defaultValue: string
  disabled?: boolean
  error?: string
  onChange: (accelerator: string) => void
  registered?: boolean
  value: string
}

const IS_MAC = /Mac/.test(navigator.userAgent)

// 每行为 [显示标签, ...按键名别名（小写）]。
const KEY_LABELS = new Map(
  [
    [IS_MAC ? '⌘' : 'Ctrl', 'commandorcontrol', 'cmdorctrl'],
    [IS_MAC ? '⌃' : 'Ctrl', 'ctrl', 'control'],
    [IS_MAC ? '⌥' : 'Alt', 'alt', 'option'],
    [IS_MAC ? '⇧' : 'Shift', 'shift'],
    [IS_MAC ? '⌘' : 'Win', 'super', 'meta', 'command', 'cmd'],
    ['↑', 'up'],
    ['↓', 'down'],
    ['←', 'left'],
    ['→', 'right'],
    ['Enter', 'return', 'enter'],
    ['Space', 'space'],
    ['Esc', 'escape', 'esc']
  ].flatMap(([label, ...names]) => names.map(name => [name, label] as const))
)

function formatKeyLabel(token: string): string {
  const t = token.trim()

  return KEY_LABELS.get(t.toLowerCase()) ?? (t.length === 1 ? t.toUpperCase() : t)
}

function modifiersFromEvent(e: KeyboardEvent<HTMLButtonElement>): string[] {
  const held: string[] = []

  if (e.ctrlKey) {
    held.push(IS_MAC ? 'Control' : 'CommandOrControl')
  }

  if (e.altKey) {
    held.push('Alt')
  }

  if (e.shiftKey) {
    held.push('Shift')
  }

  if (e.metaKey) {
    held.push(IS_MAC ? 'CommandOrControl' : 'Super')
  }

  return held
}

const FUNCTION_KEY = /^F([1-9]|1\d|2[0-4])$/

const ALIASES = new Map([
  ['Enter', 'Return'],
  ['NumpadEnter', 'Return'],
  ['Backquote', '`'],
  ['Minus', '-'],
  ['NumpadSubtract', '-'],
  ['Equal', '='],
  ['BracketLeft', '['],
  ['BracketRight', ']'],
  ['Backslash', '\\'],
  ['Semicolon', ';'],
  ['Quote', "'"],
  ['Comma', ','],
  ['Period', '.'],
  ['NumpadDecimal', '.'],
  ['Slash', '/'],
  ['NumpadDivide', '/'],
  ['NumpadAdd', 'plus'],
  ['NumpadMultiply', '*']
])

function baseKey({ code, key }: KeyboardEvent<HTMLButtonElement>): string | undefined {
  if (/^(Key[A-Z]|Digit\d)$/.test(code)) {
    return code.slice(-1)
  }

  if (/^Numpad\d$/.test(code)) {
    return `num${code.slice(-1)}`
  }

  if (FUNCTION_KEY.test(code) || /^(Space|Tab|Home|End|PageUp|PageDown|Insert|Delete|Backspace)$/.test(code)) {
    return code
  }

  if (/^Arrow(Up|Down|Left|Right)$/.test(code)) {
    return code.slice(5)
  }

  return ALIASES.get(code) ?? (/^[!-~]$/.test(key) ? key.toUpperCase() : undefined)
}

export function ShortcutRecorder({
  value,
  label,
  onChange,
  defaultValue,
  registered = true,
  error,
  disabled = false
}: ShortcutRecorderProps): React.JSX.Element {
  const t = useStrings().settings.shortcuts
  const active = usePanelActivity()
  const [held, setHeld] = useState<string[] | null>(null)
  const recording = held !== null && active && !disabled
  const stop = () => setHeld(null)

  useEffect(() => {
    if (!recording) {
      stop()

      return
    }

    window.addEventListener('blur', stop)

    return () => window.removeEventListener('blur', stop)
  }, [recording])

  const capture = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!recording) {
      return
    }

    const modifiers = modifiersFromEvent(event)
    event.stopPropagation()

    if (!modifiers.length && event.key === 'Tab') {
      stop()

      return
    }

    event.preventDefault()

    if (event.nativeEvent.isComposing || event.repeat) {
      return
    }

    if (event.key === 'Escape') {
      return stop()
    }

    if (!modifiers.length && (event.key === 'Delete' || event.key === 'Backspace')) {
      onChange('')

      return stop()
    }

    const key = baseKey(event)

    if (!key || (!modifiers.length && !FUNCTION_KEY.test(key))) {
      setHeld(modifiers)

      return
    }

    onChange([...modifiers, key].join('+'))
    stop()
  }

  const tokens = held ?? value.split('+').filter(Boolean)
  const isCustomized = value !== defaultValue

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <button
          aria-label={`${label} · ${recording ? t.recordingAria : t.editAria}`}
          className={cn(
            'group relative flex min-h-8 w-44 max-w-full flex-auto items-center justify-between gap-2 rounded-lg border px-3 py-1 text-xs transition select-none',
            recording
              ? 'border-accent bg-accent/10 ring-1 ring-accent'
              : error
                ? 'border-danger-line bg-danger-bg hover:border-danger-line'
                : 'border-line-standard bg-fill-faint hover:border-line-strong hover:bg-fill-hover',
            disabled && 'pointer-events-none opacity-40'
          )}
          disabled={disabled}
          onBlur={stop}
          onClick={event => {
            event.currentTarget.focus()
            setHeld(recording ? null : [])
          }}
          onKeyDown={capture}
          onKeyUp={event => {
            if (recording) {
              setHeld(modifiersFromEvent(event))
            }
          }}
          type="button"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 wrap-anywhere">
            {recording && tokens.length === 0 ? (
              <span className="text-[11px] text-accent animate-pulse font-medium">{t.pressKeysPrompt}</span>
            ) : tokens.length > 0 ? (
              tokens.map((token, i) => (
                <Fragment key={i}>
                  {i > 0 && <span className="text-[11px] font-medium text-muted">+</span>}
                  <kbd
                    className={cn(
                      'inline-flex max-w-full min-h-5 items-center rounded border px-1.5 font-mono text-[11px] font-medium shadow-xs',
                      recording
                        ? 'border-accent/40 bg-accent/20 text-accent'
                        : 'border-line-strong bg-fill-hover text-strong'
                    )}
                  >
                    {formatKeyLabel(token)}
                  </kbd>
                </Fragment>
              ))
            ) : (
              <span className="text-[11px] text-faint">{t.empty}</span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5 text-faint group-hover:text-muted">
            {recording ? (
              <span className="text-[10px] text-faint">{t.cancelHint}</span>
            ) : (
              <>
                {value &&
                  (registered && !error ? (
                    <Check className="size-3.5 text-success" title={t.registeredOk} />
                  ) : (
                    <AlertCircle className="size-3.5 text-danger-fg" title={error || t.registerFailed} />
                  ))}
                <Pencil className="size-3 opacity-0 transition group-hover:opacity-100" />
              </>
            )}
          </div>
        </button>

        {value && !recording && (
          <button
            aria-label={`${label} · ${t.clearAria}`}
            className={cn(BTN_ICON, 'size-8 text-faint hover:text-strong')}
            disabled={disabled}
            onClick={() => onChange('')}
            title={t.clearTitle}
            type="button"
          >
            <X />
          </button>
        )}

        {isCustomized && !recording && (
          <button
            aria-label={`${label} · ${t.resetAria}`}
            className={cn(BTN_GHOST, 'h-8 px-2 text-muted hover:text-strong')}
            disabled={disabled}
            onClick={() => onChange(defaultValue)}
            title={t.resetTitle(defaultValue)}
            type="button"
          >
            <RefreshCw className="mr-1 size-3.5" />
            <span>{t.defaultLabel}</span>
          </button>
        )}
      </div>

      {error && !recording && (
        <div className="flex items-center gap-1 text-[11px] text-danger-fg" role="alert">
          <AlertCircle className="size-3.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}
    </div>
  )
}
