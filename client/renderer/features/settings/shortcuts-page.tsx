import type React from 'react'
import { useEffect, useState } from 'react'

import { usePanelAction } from '@/shared/hooks/use-panel-action'
import { RefreshCw, Sparkles } from '@/shared/lib/icons'
import { failureText } from '@/shared/lib/ipc-error'
import { preferencesApi } from '@/shared/platform/desktop'
import { currentAuthSessionId } from '@/shared/store/auth'
import { useStrings } from '@/shared/strings'
import { BTN_SUBTLE, ErrorBanner, HINT_TEXT, SettingCard, SettingsSectionIntro, ShortcutRecorder } from '@/ui'
import {
  DEFAULT_SHORTCUTS,
  type DesktopShortcutsConfig,
  type DesktopShortcutsState,
  SHORTCUT_ACTIONS
} from '@ipc/contracts'
import { awaitLocalIpc, retryLocalIpc } from '@runtime'

function valid(state: DesktopShortcutsState): boolean {
  return (
    Number.isSafeInteger(state?.revision) &&
    SHORTCUT_ACTIONS.every(
      id =>
        typeof state.config?.[id] === 'string' &&
        typeof state.status?.[id]?.registered === 'boolean' &&
        [undefined, 'occupied', 'registerFailed', 'invalid'].includes(state.status[id].error)
    )
  )
}

function newer(current: DesktopShortcutsState | null, next: DesktopShortcutsState) {
  return !current || next.revision > current.revision ? next : current
}

export function ShortcutsPage(): React.JSX.Element {
  const dict = useStrings()
  const t = dict.settings.shortcuts
  const [state, setState] = useState<DesktopShortcutsState | null>(null)
  const { run, busy } = usePanelAction()
  const [loadError, setLoadError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let active = true
    let received = false
    const { shortcuts } = preferencesApi()

    const receive = (next: DesktopShortcutsState) => {
      if (!active) {
        return
      }

      if (!valid(next)) {
        setLoadError(t.registerFailed)

        return
      }

      setState(previous => newer(previous, next))
      setLoadError(null)
    }

    const off = shortcuts.onChanged(next => {
      received = valid(next)
      receive(next)
    })

    void retryLocalIpc(
      async () => {
        const current = await shortcuts.get()

        if (!valid(current)) {
          throw new Error(t.registerFailed)
        }

        return current
      },
      () => active && !received
    ).then(
      next => {
        if (next) {
          receive(next)
        }
      },
      error => {
        if (active) {
          setLoadError(failureText(error, t.registerFailed))
        }
      }
    )

    return () => {
      active = false
      off()
    }
  }, [attempt, t.registerFailed])

  const apply = (shortcuts: Partial<DesktopShortcutsConfig>) => {
    const authSessionId = currentAuthSessionId()

    if (busy || !state || !authSessionId) {
      return
    }

    const { openMain, toggleVisibility } = { ...state.config, ...shortcuts }

    if (openMain && openMain === toggleVisibility) {
      setLoadError(t.occupied)

      return
    }

    void run(
      async () => {
        const result = await awaitLocalIpc(preferencesApi().shortcuts.set({ authSessionId, shortcuts }))

        if (!valid(result)) {
          throw new Error(t.registerFailed)
        }

        if (currentAuthSessionId() === authSessionId) {
          setState(previous => newer(previous, result))
          setLoadError(null)
        }
      },
      { failure: t.registerFailed }
    )
  }

  const isAllDefault = SHORTCUT_ACTIONS.every(id => state?.config[id] === DEFAULT_SHORTCUTS[id])
  const ready = !!state && !busy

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
        {SHORTCUT_ACTIONS.map(id => (
          <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between" key={id}>
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-strong">{t[id]}</div>
              <div className="mt-0.5 text-[11px] leading-relaxed text-muted">{t[`${id}Desc`]}</div>
            </div>
            <ShortcutRecorder
              defaultValue={DEFAULT_SHORTCUTS[id]}
              disabled={!ready}
              error={state?.status[id].error && t[state.status[id].error]}
              label={t[id]}
              onChange={val => void apply({ [id]: val })}
              registered={state?.status[id].registered}
              value={state?.config[id] ?? DEFAULT_SHORTCUTS[id]}
            />
          </div>
        ))}
      </SettingCard>

      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-1">
        <div className="flex min-w-0 items-center gap-1.5 text-faint">
          <Sparkles className="size-3.5 shrink-0 text-accent" />
          <p className={HINT_TEXT}>{t.pressKeysHint}</p>
        </div>

        {state && !isAllDefault && (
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
