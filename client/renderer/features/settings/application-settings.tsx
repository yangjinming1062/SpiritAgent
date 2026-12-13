import { useStore } from '@nanostores/react'
import type React from 'react'

import { usePanelAction } from '@/shared/hooks/use-panel-action'
import { $locale } from '@/shared/store/locale'
import { useStrings } from '@/shared/strings'
import { PanelSelect, SettingCard, SettingRow } from '@/ui'

import { saveRunnerSettings } from './station/runner-settings'

export function ApplicationSettings(): React.JSX.Element {
  const locale = useStore($locale)
  const strings = useStrings()
  const { run, busy: savingLanguage } = usePanelAction()

  const changeLanguage = (value: string): void => {
    void run(() => saveRunnerSettings({ language: value }), {
      failure: strings.settings.application.languageSaveFailed
    })
  }

  return (
    <SettingCard>
      <SettingRow label={strings.settings.application.languageLabel}>
        <PanelSelect
          ariaLabel={strings.settings.application.languageLabel}
          disabled={savingLanguage}
          onChange={changeLanguage}
          options={[
            { value: 'zh', label: '简体中文' },
            { value: 'en', label: 'English' }
          ]}
          value={locale}
        />
      </SettingRow>
    </SettingCard>
  )
}
