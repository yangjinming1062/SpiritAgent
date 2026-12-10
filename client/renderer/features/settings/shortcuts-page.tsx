import type React from 'react'
import { useEffect, useState } from 'react'

import { RefreshCw, Sparkles } from '@/shared/lib/icons'
import { failureText } from '@/shared/lib/ipc-error'
import { preferencesApi } from '@/shared/platform/desktop'
import { notifyError } from '@/shared/store/notifications'
import { useStrings } from '@/shared/strings'
import { BTN_SUBTLE, ErrorBanner, HINT_TEXT, SettingCard, SettingsSectionIntro, ShortcutRecorder } from '@/ui'
import { DEFAULT_SHORTCUTS, type DesktopShortcutsConfig, type DesktopShortcutsState } from '@ipc/contracts'

const INITIAL_STATE: DesktopShortcutsState = {
  config: { ...DEFAULT_SHORTCUTS },
  status: {
    openMain: { registered: false },
    toggleVisibility: { registered: false }
  }
}

const SHORTCUT_ROWS: readonly {
  descKey: 'openMainDesc' | 'toggleVisibilityDesc'
  id: keyof DesktopShortcutsConfig
  labelKey: 'openMain' | 'toggleVisibility'
}[] = [
  { descKey: 'toggleVisibilityDesc', id: 'toggleVisibility', labelKey: 'toggleVisibility' },
  { descKey: 'openMainDesc', id: 'openMain', labelKey: 'openMain' }
]

export function ShortcutsPage(): React.JSX.Element {
  const dict = useStrings()
  const t = dict.settings.shortcuts
  const [state, setState] = useState<DesktopShortcutsState>(INITIAL_STATE)
  const [ready, setReady] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let active = true
    let receivedChange = false
    const { shortcuts } = preferencesApi()

    const off = shortcuts.onChanged(next => {
      if (active) {
        receivedChange = true
        setState(next)
        setReady(true)
        setLoadError(null)
      }
    })

    void shortcuts.get().then(
      current => {
        if (active && !receivedChange) {
          setState(current)
          setReady(true)
          setLoadError(null)
        }
      },
      error => {
        if (active && !receivedChange) {
          setLoadError(failureText(error, t.registerFailed))
        }
      }
    )

    return () => {
      active = false
      off()
    }
  }, [attempt, t.registerFailed])

  const apply = async (shortcuts: Partial<DesktopShortcutsConfig>): Promise<void> => {
    try {
      await preferencesApi().shortcuts.set({ shortcuts })
    } catch (err) {
      notifyError(err, t.registerFailed)
    }
  }

  const isAllDefault = SHORTCUT_ROWS.every(({ id }) => state.config[id] === DEFAULT_SHORTCUTS[id])

  return (
    <div className="space-y-5">
      <SettingsSectionIntro hint={t.intro} title={t.heading} />
      {loadError && (
        <ErrorBanner
          message={loadError}
          onRetry={() => {
            setLoadError(null)
            setAttempt(value => value + 1)
          }}
          retryLabel={dict.common.retry}
        />
      )}
      <SettingCard>
        {SHORTCUT_ROWS.map(({ descKey, id, labelKey }) => (
          <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between" key={id}>
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-strong">{t[labelKey]}</div>
              <div className="mt-0.5 text-[11px] leading-relaxed text-muted">{t[descKey]}</div>
            </div>
            <ShortcutRecorder
              defaultValue={DEFAULT_SHORTCUTS[id]}
              disabled={!ready}
              error={state.status[id]?.error}
              onChange={val => void apply({ [id]: val })}
              registered={state.status[id]?.registered}
              value={state.config[id]}
            />
          </div>
        ))}
      </SettingCard>

      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-1">
        <div className="flex items-center gap-1.5 text-faint">
          <Sparkles className="size-3.5 shrink-0 text-accent" />
          <p className={HINT_TEXT}>{t.pressKeysHint}</p>
        </div>

        {!isAllDefault && (
          <button
            className={BTN_SUBTLE}
            disabled={!ready}
            onClick={() => void apply({ ...DEFAULT_SHORTCUTS })}
            type="button"
          >
            <RefreshCw className="size-3.5" />
            <span>{t.resetAll}</span>
          </button>
        )}
      </div>
    </div>
  )
}
