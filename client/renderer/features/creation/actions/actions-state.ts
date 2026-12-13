import { atom } from 'nanostores'

import { registerStorageClearHandler } from '@/shared/lib/storage'
import { type ActionComposerSnapshot, type ActionsUiSnapshot, isActionsUiSnapshot } from '@ipc/contracts'

const FALLBACK: ActionsUiSnapshot = { composer: null }

// 动作编辑器草稿是会话级状态：跨切页与模式交接保留、换号清空，不落盘。
const ui = atom<ActionsUiSnapshot>(FALLBACK)

export const $actionsUi = ui

export function updateActionsLibrary(patch: Pick<ActionsUiSnapshot, 'group' | 'query'>): void {
  ui.set({ ...ui.get(), ...patch })
}

export function updateActionsComposer(
  next: ActionComposerSnapshot | null | ((current: ActionComposerSnapshot | null) => ActionComposerSnapshot | null)
): void {
  ui.set({ ...ui.get(), composer: typeof next === 'function' ? next(ui.get().composer) : next })
}

export function exportActionsUiSnapshot(): ActionsUiSnapshot {
  return structuredClone(ui.get())
}

export function importActionsUiSnapshot(snapshot: ActionsUiSnapshot): void {
  if (isActionsUiSnapshot(snapshot)) {
    ui.set(structuredClone(snapshot))
  }
}

registerStorageClearHandler(() => {
  ui.set(FALLBACK)
})
