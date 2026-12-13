import { useStore } from '@nanostores/react'
import type React from 'react'
import { useLayoutEffect, useRef, useState } from 'react'

import { useActionMenu } from '@/shared/hooks/use-anchored-menu'
import { probeInteractiveRegions, useInteractiveRegion } from '@/shared/lib/interactive-regions'
import { log } from '@/shared/lib/log'
import { $surfaceCompanion, setSurfaceCompanion } from '@/shared/store/surfaces'
import { useStrings } from '@/shared/strings'
import type { SurfaceCompanionPreference } from '@ipc/contracts'

import styles from './companion-menu.module.css'

export function CompanionMenu({ onShow }: { onShow?: () => void } = {}): React.JSX.Element {
  const state = useStore($surfaceCompanion)
  const strings = useStrings().common.companionControl
  const { open, close, rootRef, trigger, menu } = useActionMenu()
  const [error, setError] = useState(false)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  useInteractiveRegion('surface-companion-menu', rootRef, undefined, undefined, 1)
  useInteractiveRegion('surface-companion-menu-popup', menu.ref, undefined, undefined, 1)

  useLayoutEffect(() => {
    probeInteractiveRegions(1)
  }, [open])

  useLayoutEffect(() => {
    if (error && open && !saving) {
      menu.ref.current?.querySelector<HTMLButtonElement>('button')?.focus()
    }
  }, [error, open, saving, menu.ref])

  const change = async (preference: SurfaceCompanionPreference): Promise<void> => {
    if (savingRef.current) {
      return
    }

    savingRef.current = true
    setSaving(true)

    try {
      await setSurfaceCompanion(preference)

      if (preference.enabled) {
        onShow?.()
      }

      setError(false)

      if (menu.ref.current) {
        close()
      }
    } catch (cause) {
      log.warn('companion-menu', 'Could not save companion preference', cause)
      setError(true)
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  return (
    <div className={styles.root} onDoubleClick={event => event.stopPropagation()} ref={rootRef}>
      <button {...trigger} className={styles.trigger} title={strings.title} type="button">
        {strings.title}
      </button>
      {open && (
        <div {...menu} aria-label={strings.title} className={styles.menu}>
          <button
            aria-checked={state.preference.enabled}
            className={styles.item}
            disabled={saving}
            onClick={() => void change({ ...state.preference, enabled: !state.preference.enabled })}
            role="menuitemcheckbox"
            tabIndex={-1}
            type="button"
          >
            <span className={styles.mark}>{state.preference.enabled ? '✓' : ''}</span>
            {strings.show}
          </button>
          <div className={styles.separator} />
          {(['left', 'right'] as const).map(side => (
            <button
              aria-checked={state.preference.side === side}
              className={styles.item}
              disabled={saving}
              key={side}
              onClick={() => void change({ ...state.preference, side })}
              role="menuitemradio"
              tabIndex={-1}
              type="button"
            >
              <span className={styles.mark}>{state.preference.side === side ? '✓' : ''}</span>
              {side === 'left' ? strings.left : strings.right}
            </button>
          ))}
          {error && (
            <p className={styles.error} role="alert">
              {strings.saveFailed}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
