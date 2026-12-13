import { useState } from 'react'

import { useAsyncLoader } from '@/shared/hooks/use-async-loader'
import { useAutoSave } from '@/shared/hooks/use-auto-save'
import { captureAuthScope } from '@/shared/lib/authed-api'
import { cn } from '@/shared/lib/utils'
import { notifyError } from '@/shared/store/notifications'
import { useStrings } from '@/shared/strings'
import {
  AsyncSection,
  CapsuleTabs,
  INPUT_CLASS,
  SaveStatus,
  SettingGroup,
  SettingRow,
  SettingsSectionIntro,
  Toggle
} from '@/ui'
import { type RunnerSettings, validRunnerSetting } from '@ipc/contracts'

import { readRunnerSettings, saveRunnerSettings } from './runner-settings'

const FIELDS = [
  ['terminal.ssh.host', 'sshHost', 'text'],
  ['terminal.ssh.port', 'sshPort', 'number'],
  ['terminal.ssh.user', 'sshUser', 'text'],
  ['terminal.ssh.password', 'sshPassword', 'password'],
  ['terminal.ssh.key', 'sshKey', 'text']
] as const

type Edits = Partial<RunnerSettings>
const validPort = (port: number) => validRunnerSetting('terminal.ssh.port', port)

export function RunnerPage() {
  const t = useStrings()
  const r = t.settings.runner
  const loader = useAsyncLoader(readRunnerSettings)
  const [edits, setEdits] = useState<Edits>({})
  const [invalidPort, setInvalidPort] = useState<string | null>(null)

  async function save(changes: Edits) {
    const current = captureAuthScope()

    await saveRunnerSettings(changes)

    if (!current?.()) {
      return
    }

    loader.setData(previous => (previous ? { ...previous, ...changes } : null))
    setEdits(latest =>
      latest === changes
        ? {}
        : Object.fromEntries(Object.entries(latest).filter(([key, value]) => Reflect.get(changes, key) !== value))
    )
  }

  const { status, retry } = useAutoSave({
    value: Object.keys(edits).length ? edits : null,
    onSave: save,
    onError: error => notifyError(error, r.saveFailed)
  })

  const update = (fields: Edits) => setEdits(prev => ({ ...prev, ...fields }))
  const values = loader.data && { ...loader.data, ...edits }

  function changePort(raw: string) {
    if (validPort(Number(raw))) {
      setInvalidPort(null)
      update({ 'terminal.ssh.port': Number(raw) })
    } else {
      setInvalidPort(raw)
      setEdits(({ 'terminal.ssh.port': _port, ...rest }) => rest)
    }
  }

  return (
    <AsyncSection
      error={loader.error}
      errorTitle={r.failedLoad}
      isLoading={loader.isLoading}
      loadingLabel={r.loading}
      onRetry={loader.reload}
      retryLabel={t.common.retry}
    >
      {values && (
        <div className="space-y-6">
          <SettingsSectionIntro hint={r.intro} title={r.title} />
          <SettingGroup heading={r.terminal}>
            <SettingRow label={r.terminalEnvType}>
              <CapsuleTabs
                ariaLabel={r.terminalEnvType}
                onChange={value => update({ 'terminal.env_type': value })}
                options={[
                  { value: 'local', label: r.envLocal },
                  { value: 'ssh', label: 'SSH' }
                ]}
                size="sm"
                value={values['terminal.env_type']}
              />
            </SettingRow>
          </SettingGroup>
          {values['terminal.env_type'] === 'ssh' && (
            <SettingGroup heading={r.ssh}>
              {FIELDS.map(([key, label, type]) => {
                const port = type === 'number'
                const invalid = port && (invalidPort !== null || !validPort(values[key]))

                return (
                  <SettingRow
                    description={
                      invalid && (
                        <span className="text-danger-fg" role="alert">
                          {r.portRange}
                        </span>
                      )
                    }
                    key={key}
                    label={r[label]}
                  >
                    <input
                      aria-invalid={invalid || undefined}
                      aria-label={r[label]}
                      className={cn(INPUT_CLASS, port ? 'w-36' : 'w-full sm:w-60', invalid && 'border-danger-fg')}
                      max={port ? 65535 : undefined}
                      min={port ? 1 : undefined}
                      onChange={event =>
                        port ? changePort(event.target.value) : update({ [key]: event.target.value })
                      }
                      required={port}
                      type={type}
                      value={port ? (invalidPort ?? values[key]) : values[key]}
                    />
                  </SettingRow>
                )
              })}
            </SettingGroup>
          )}
          <SettingGroup heading={r.browser}>
            <SettingRow label={r.browserAllowPrivateUrls}>
              <Toggle
                ariaLabel={r.browserAllowPrivateUrls}
                checked={values['browser.allow_private_urls']}
                onChange={v => update({ 'browser.allow_private_urls': v })}
              />
            </SettingRow>
          </SettingGroup>
          <SettingGroup heading={r.security}>
            <SettingRow label={r.securityRedactSecrets}>
              <Toggle
                ariaLabel={r.securityRedactSecrets}
                checked={values['security.redact_secrets']}
                onChange={v => update({ 'security.redact_secrets': v })}
              />
            </SettingRow>
          </SettingGroup>
          <SaveStatus
            errorLabel={r.saveFailed}
            onRetry={retry}
            retryLabel={t.common.retry}
            savedLabel={r.saveSuccess}
            savingLabel={t.common.saving}
            status={status}
          />
        </div>
      )}
    </AsyncSection>
  )
}
