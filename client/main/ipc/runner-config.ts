import type { WebContents } from 'electron'

import {
  RUNNER_DEFAULTS,
  type RunnerSettings,
  type ToolsetResult,
  validRunnerSetting,
  validRunnerSettings
} from '@ipc/contracts'

import { isRecord } from '../../../shared/is-record'
import type { RunnerTools } from '../../../shared/runner'
import type { MainIpc } from '../shared/ipc'
import { setClientLanguage } from '../shared/lib/client-language'
import * as store from '../shared/lib/runner-config-store'
import { buildToolsetRoster, isToolsetId } from '../shared/lib/toolset-index'

interface RunnerConfigIpcDeps {
  currentSessionId: () => string | null
  getTools: () => RunnerTools
  ipcMain: MainIpc
  isSettingsSender: (sender: WebContents) => boolean
}

const denied = { error: 'Settings session is no longer active', ok: false } as const

function validEdit(input: Record<string, unknown>): input is Partial<RunnerSettings> {
  return Object.keys(input).length > 0 && Object.entries(input).every(([key, value]) => validRunnerSetting(key, value))
}

// 只返回可编辑项，布尔值与 Runner 的 is_truthy_value 使用相同语义。
function readSettings(): RunnerSettings {
  const config = store.read()

  const fields = Object.entries(RUNNER_DEFAULTS).map(([path, fallback]): [string, unknown] => {
    const value =
      path.split('.').reduce<unknown>((node, key) => (isRecord(node) ? node[key] : undefined), config) ?? fallback

    if (typeof fallback === 'boolean') {
      return [path, typeof value === 'string' ? /^(1|true|yes|on)$/i.test(value.trim()) : Boolean(value)]
    }

    if (typeof fallback === 'number') {
      return [path, Number.isFinite(Number(value)) ? Number(value) : 0]
    }

    return [path, value]
  })

  const settings = Object.fromEntries(fields)

  if (!validRunnerSettings(settings)) {
    throw new Error('Invalid runner settings')
  }

  return settings
}

export function registerRunnerConfigIpc({
  ipcMain,
  currentSessionId,
  isSettingsSender,
  getTools
}: RunnerConfigIpcDeps): void {
  const allowed = (sender: WebContents, session: unknown) =>
    !!session && isSettingsSender(sender) && session === currentSessionId()

  const list = (): ToolsetResult => ({
    ok: true,
    toolsets: buildToolsetRoster(getTools(), store.getDisabledToolsets())
  })

  ipcMain.handle('spiritagent:runner-config:read', ({ sender }, session: unknown) =>
    allowed(sender, session) ? { ok: true, config: readSettings() } : denied
  )
  ipcMain.handle('spiritagent:runner-config:patch', async ({ sender }, payload: unknown) => {
    if (!isRecord(payload) || !allowed(sender, payload.authSessionId)) {
      return denied
    }

    const { changes, authSessionId } = payload
    const isCurrent = () => currentSessionId() === authSessionId

    if (isRecord(changes)) {
      if (Object.hasOwn(changes, 'language') && Object.keys(changes).length === 1) {
        return setClientLanguage(changes.language, isCurrent)
      }

      if (validEdit(changes)) {
        return store.mutate(config => store.applyFields(config, changes), { isCurrent })
      }
    }

    return { ok: false, error: 'Invalid settings' }
  })

  ipcMain.handle('spiritagent:toolsets:list', ({ sender }, session: unknown) =>
    allowed(sender, session) ? list() : denied
  )
  ipcMain.handle('spiritagent:toolset:set-enabled', async ({ sender }, payload: unknown) => {
    if (!isRecord(payload) || !allowed(sender, payload.authSessionId)) {
      return denied
    }

    const { enabled, id, authSessionId } = payload

    if (!isToolsetId(id) || typeof enabled !== 'boolean') {
      return { ok: false, error: 'Invalid toolset' }
    }

    const isCurrent = () => currentSessionId() === authSessionId

    const result = await store.mutate(
      config => {
        const disabled = store.getDisabledToolsets()

        if (enabled) {
          disabled.delete(id)
        } else {
          disabled.add(id)
        }

        config.toolsets = { ...(isRecord(config.toolsets) ? config.toolsets : {}), disabled: [...disabled].sort() }
      },
      { isCurrent }
    )

    if (!result.ok) {
      return result
    }

    return isCurrent() ? list() : denied
  })
}
