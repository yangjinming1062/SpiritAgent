import { isDeepStrictEqual } from 'node:util'

import { globalShortcut, type WebContents } from 'electron'

import {
  DEFAULT_SHORTCUTS,
  type DesktopShortcutsConfig,
  type DesktopShortcutsState,
  SHORTCUT_ACTIONS,
  type ShortcutRegistrationStatus
} from '@ipc/contracts'
import { errorMessage } from '@runtime'

import { isRecord } from '../../../shared/is-record'
import type { MainIpc } from '../shared/ipc'
import * as store from '../shared/lib/runner-config-store'
import { broadcastToRenderers } from '../shared/utils'

interface ShortcutsIpcDeps {
  currentSessionId: () => string | null
  ipcMain: MainIpc
  isSettingsSender: (sender: WebContents) => boolean
  rememberLog: (chunk: string) => void
  toggleSurface: () => void
  toggleMainWindow: () => void
}

type Action = keyof DesktopShortcutsConfig
let deps: ShortcutsIpcDeps
let state: DesktopShortcutsState | undefined
const registered = new Map<Action, string>()
const modifier = /^(commandorcontrol|cmdorctrl|command|cmd|control|ctrl|super|meta|alt|option|shift)$/i

// 全局快捷键不能占用单独的字符键。具体键位和系统冲突由 Electron 判定。
function validShortcut(value: unknown): value is string {
  if (value === '') {
    return true
  }

  if (typeof value !== 'string' || value.length > 96 || !/^[!-~]+$/.test(value)) {
    return false
  }

  const parts = value.toLowerCase().split('+')
  const key = parts.pop()

  if (!key || modifier.test(key)) {
    return false
  }

  return parts.length === 0
    ? /^f(?:[1-9]|1\d|2[0-4])$/.test(key)
    : parts.every(part => modifier.test(part)) && new Set(parts).size === parts.length
}

function readConfig(source: unknown): DesktopShortcutsConfig {
  const value = (action: Action) => {
    const field = isRecord(source) ? source[action] : undefined

    return field === undefined ? DEFAULT_SHORTCUTS[action] : typeof field === 'string' ? field : ''
  }

  return { openMain: value('openMain'), toggleVisibility: value('toggleVisibility') }
}

function register(action: Action, shortcut: string): ShortcutRegistrationStatus {
  const held = registered.get(action)

  if (held) {
    return held === shortcut ? { registered: true } : { registered: false, error: 'registerFailed' }
  }

  if (!validShortcut(shortcut)) {
    return { registered: false, error: 'invalid' }
  }

  if (!shortcut) {
    return { registered: false }
  }

  try {
    const success = globalShortcut.register(shortcut, () => {
      if (!state?.status[action].registered || state.config[action] !== shortcut) {
        return
      }

      if (action === 'toggleVisibility') {
        deps.toggleMainWindow()
      } else {
        deps.toggleSurface()
      }
    })

    if (!success) {
      return { registered: false, error: 'occupied' }
    }

    registered.set(action, shortcut)

    return { registered: true }
  } catch (error) {
    deps.rememberLog(`[shortcuts] register ${action}: ${errorMessage(error)}`)

    return { registered: false, error: 'registerFailed' }
  }
}

export function syncShortcutsFromConfig(): DesktopShortcutsState {
  const source = store.read().shortcuts
  const config = readConfig(source)
  const invalid = (id: Action) => isRecord(source) && Object.hasOwn(source, id) && typeof source[id] !== 'string'

  if (
    state &&
    SHORTCUT_ACTIONS.every(id => !state?.status[id].error && !invalid(id) && state?.config[id] === config[id])
  ) {
    return state
  }

  // 互换时先释放两项，保持未变更的绑定，有冲突的绑定在下次同步时重试。
  for (const [action, shortcut] of registered) {
    if (config[action] === shortcut) {
      continue
    }

    try {
      globalShortcut.unregister(shortcut)
      registered.delete(action)
    } catch (error) {
      deps.rememberLog(`[shortcuts] unregister ${action}: ${errorMessage(error)}`)
    }
  }

  const status = {
    toggleVisibility: register('toggleVisibility', config.toggleVisibility),
    openMain: register('openMain', config.openMain)
  }

  for (const action of SHORTCUT_ACTIONS) {
    if (invalid(action)) {
      status[action] = { registered: false, error: 'invalid' }
    }
  }

  if (!state || !isDeepStrictEqual(state.config, config) || !isDeepStrictEqual(state.status, status)) {
    state = { config, status, revision: (state?.revision ?? 0) + 1 }
    broadcastToRenderers('spiritagent:shortcuts:changed', state)
  }

  return state
}

export function cleanupShortcuts(): void {
  try {
    globalShortcut.unregisterAll()
  } catch (error) {
    deps.rememberLog(`[shortcuts] cleanup: ${errorMessage(error)}`)
  }

  registered.clear()
  state = undefined
}

export function registerShortcutsIpc(options: ShortcutsIpcDeps): void {
  deps = options
  const { ipcMain, currentSessionId, isSettingsSender } = options
  ipcMain.handle('spiritagent:shortcuts:get', ({ sender }) => {
    if (!isSettingsSender(sender)) {
      throw new Error('Only settings windows can read shortcuts')
    }

    return state ?? syncShortcutsFromConfig()
  })
  ipcMain.handle('spiritagent:shortcuts:set', async ({ sender }, payload: unknown) => {
    const session = currentSessionId()

    if (!session || !isSettingsSender(sender) || !isRecord(payload) || payload.authSessionId !== session) {
      throw new Error('Shortcut editor is no longer active')
    }

    const changes = payload.shortcuts

    if (
      !isRecord(changes) ||
      !Object.keys(changes).length ||
      !Object.entries(changes).every(
        ([action, key]) => SHORTCUT_ACTIONS.some(id => id === action) && validShortcut(key)
      )
    ) {
      throw new Error('Invalid shortcuts')
    }

    const result = await store.mutate(
      config => {
        const next = { ...readConfig(config.shortcuts), ...changes }

        if (next.openMain && next.openMain.toLowerCase() === next.toggleVisibility.toLowerCase()) {
          throw new Error('The shortcuts must be different')
        }

        config.shortcuts = next
      },
      { pushRunner: false, isCurrent: () => currentSessionId() === session }
    )

    if (!result.ok) {
      throw new Error(result.error)
    }

    if (currentSessionId() !== session) {
      throw new Error('Shortcut editor is no longer active')
    }

    return syncShortcutsFromConfig()
  })
}
