import path from 'node:path'

import type { IpcMain } from 'electron'

import { IPC, type IpcInvokeContract } from '@ipc/contracts'

import * as store from '../shared/lib/runner-config-store'
import { buildSkillSummaries } from '../shared/lib/skill-index'
import { buildToolsetRoster, isToolsetId } from '../shared/lib/toolset-index'

interface SkillsIpcDeps {
  spiritagentHome: string
  getRunnerBridge: () => null | { getTools: () => Record<string, unknown>[] }
  ipcMain: IpcMain
}

type SkillSetEnabledPayload = Parameters<IpcInvokeContract['spiritagent:skill:set-enabled']>[0]
type ToolsetSetEnabledPayload = Parameters<IpcInvokeContract['spiritagent:toolset:set-enabled']>[0]

// 技能与工具集的启/禁用共用同一写入路径（校验字段、在 disabled 集合增删并写回），差异通过 section / idField 注入。
async function toggleDisabled({
  section,
  idField,
  idValue,
  enabled
}: {
  section: 'skills' | 'toolsets'
  idField: 'name' | 'id'
  idValue: unknown
  enabled: unknown
}): Promise<{ error: string; ok: false } | { error?: undefined; ok: true }> {
  if (typeof idValue !== 'string' || !idValue) {
    return { error: `invalid ${idField}`, ok: false }
  }

  if (typeof enabled !== 'boolean') {
    return { error: 'invalid enabled', ok: false }
  }

  // 读取与修改都在串行写任务内，不能按队列外快照跳过排队中的反向操作。
  const result = await store.mutate(config => {
    const slot = (config[section] as { disabled?: unknown } | undefined) ?? {}
    const next = store.getDisabledSet(section)

    if (enabled) {
      next.delete(idValue)
    } else {
      next.add(idValue)
    }

    config[section] = { ...slot, disabled: [...next].sort() }
  })

  return result.ok ? { ok: true } : { error: result.error ?? 'mutate failed', ok: false }
}

export function registerSkillsIpc({ spiritagentHome, getRunnerBridge, ipcMain }: SkillsIpcDeps): void {
  const skillsRoot = path.join(spiritagentHome, 'skills')
  const loadToolsetSchemas = (): Record<string, unknown>[] => getRunnerBridge()?.getTools() ?? []

  ipcMain.handle(IPC.invoke.skillsList, () => ({
    ok: true,
    skills: buildSkillSummaries(skillsRoot, store.getDisabledSet())
  }))

  ipcMain.handle(IPC.invoke.skillSetEnabled, async (_evt, payload?: SkillSetEnabledPayload) => {
    const { enabled, name } = payload ?? {}

    if (enabled === true) {
      const summary = buildSkillSummaries(skillsRoot, store.getDisabledSet()).find(s => s.name === name)

      if (!summary || !summary.compatible) {
        return { error: 'Skill is not available on the current platform.', ok: false }
      }
    }

    const result = await toggleDisabled({ section: 'skills', idField: 'name', idValue: name, enabled })

    if (!result.ok) {
      return result
    }

    return { ok: true, skills: buildSkillSummaries(skillsRoot, store.getDisabledSet()) }
  })

  ipcMain.handle(IPC.invoke.toolsetsList, () => ({
    ok: true,
    toolsets: buildToolsetRoster(loadToolsetSchemas(), store.getDisabledSet('toolsets'))
  }))

  ipcMain.handle(IPC.invoke.toolsetSetEnabled, async (_evt, payload?: ToolsetSetEnabledPayload) => {
    if (!isToolsetId(payload?.id)) {
      return { error: 'Unknown toolset.', ok: false }
    }

    const schemas = loadToolsetSchemas()

    const result = await toggleDisabled({
      section: 'toolsets',
      idField: 'id',
      idValue: payload?.id,
      enabled: payload?.enabled
    })

    if (!result.ok) {
      return result
    }

    return { ok: true, toolsets: buildToolsetRoster(schemas, store.getDisabledSet('toolsets')) }
  })
}
