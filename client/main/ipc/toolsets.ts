import type { IpcMain } from 'electron'

import { IPC, type IpcInvokeContract } from '@ipc/contracts'

import { isRecord } from '../../../shared/is-record'
import type { RunnerTools } from '../../../shared/runner'
import * as store from '../shared/lib/runner-config-store'
import { buildToolsetRoster, isToolsetId } from '../shared/lib/toolset-index'

interface ToolsetsIpcDeps {
  getTools: () => RunnerTools
  ipcMain: IpcMain
}

type ToolsetSetEnabledPayload = Parameters<IpcInvokeContract['spiritagent:toolset:set-enabled']>[0]

export function registerToolsetsIpc({ getTools, ipcMain }: ToolsetsIpcDeps): void {
  const list = () => ({
    ok: true,
    toolsets: buildToolsetRoster(getTools(), store.getDisabledToolsets())
  })

  ipcMain.handle(IPC.invoke.toolsetsList, list)
  ipcMain.handle(IPC.invoke.toolsetSetEnabled, async (_evt, payload?: ToolsetSetEnabledPayload) => {
    const { enabled, id } = payload ?? {}

    if (!isToolsetId(id)) {
      return { error: 'Unknown toolset.', ok: false }
    }

    if (typeof enabled !== 'boolean') {
      return { error: 'invalid enabled', ok: false }
    }

    const result = await store.mutate(config => {
      const toolsets = isRecord(config.toolsets) ? config.toolsets : {}
      const disabled = store.getDisabledToolsets()

      if (enabled) {
        disabled.delete(id)
      } else {
        disabled.add(id)
      }

      config.toolsets = { ...toolsets, disabled: [...disabled].sort() }
    })

    return result.ok ? list() : { error: result.error, ok: false }
  })
}
