import { atom, computed } from 'nanostores'

import { shellApi } from '@/shared/platform/desktop'
import { getStrings } from '@/shared/strings'
import {
  DEFAULT_NAVIGATION,
  type DesktopSurfaceChangedEvent,
  type DesktopSurfaceOpenPayload,
  type SurfaceCompanionPreference,
  type SurfaceCompanionState
} from '@ipc/contracts'
import { awaitLocalIpc } from '@runtime'

import { notifyError } from './notifications'
import { $presentation } from './presentation'
import { watchWindowState } from './window-state'

export const $mainStageVisible = atom(false)
export const $surfaceOpen = atom(false)
export const $surfaceMaximized = atom(false)
export const $surfaceOpenVisible = atom(false)
export const $surfaceScreenLocked = atom(false)
// 桌面精灵窗的实际显隐（托盘、快捷键、右键隐藏或最小化）；收到主进程快照前按可见处理。
export const $surfaceSpriteVisible = atom(true)
let appliedRevision = -1
export const $surfaceCompanion = atom<SurfaceCompanionState>({
  hiddenReason: 'window-hidden',
  preference: { enabled: true, side: 'right' },
  visible: false
})

export type SurfaceRole = 'main' | 'sprite' | 'desktop'
export const $surfaceRole = atom<SurfaceRole | null>(null)

export function setSurfaceRole(role: SurfaceRole): void {
  $surfaceRole.set(role)
}

export const $spriteStageShown = computed(
  [$presentation, $surfaceOpen, $surfaceSpriteVisible],
  (presentation, open, visible) =>
    presentation.effectiveMode === 'window' && presentation.windowInputEnabled && !open && visible
)

/** 主进程同步的实际可见舞台，供现有桌面连接上报。 */
export function visualSurface(): 'desktop' | 'life' | 'sprite' | 'none' {
  const presentation = $presentation.get()

  if ($surfaceScreenLocked.get() || presentation.fullscreen) {
    return 'none'
  }

  if (presentation.effectiveMode === 'desktop') {
    return presentation.status === 'active' && presentation.stageAvailable ? 'desktop' : 'none'
  }

  if ($surfaceOpen.get() && $surfaceCompanion.get().visible) {
    return 'life'
  }

  return $spriteStageShown.get() ? 'sprite' : 'none'
}

export function isCompanionStageVisible(): boolean {
  if ($surfaceScreenLocked.get() || document.visibilityState === 'hidden') {
    return false
  }

  const role = $surfaceRole.get()

  if (role === 'desktop') {
    return false
  }

  if (role === 'sprite') {
    return $spriteStageShown.get()
  }

  return (
    role === 'main' &&
    $mainStageVisible.get() &&
    $presentation.get().effectiveMode === 'window' &&
    $surfaceOpen.get() &&
    $surfaceCompanion.get().visible
  )
}

function applySurfaceState(state: DesktopSurfaceChangedEvent): void {
  if (
    !Number.isSafeInteger(state?.revision) ||
    state.revision < 0 ||
    typeof state.open !== 'boolean' ||
    typeof state.openVisible !== 'boolean' ||
    typeof state.maximized !== 'boolean' ||
    typeof state.screenLocked !== 'boolean' ||
    typeof state.spriteVisible !== 'boolean' ||
    typeof state.companion?.visible !== 'boolean' ||
    typeof state.companion.preference?.enabled !== 'boolean' ||
    !['left', 'right'].includes(state.companion.preference.side) ||
    ![null, 'layout', 'screen-locked', 'minimized', 'window-hidden'].includes(state.companion.hiddenReason)
  ) {
    throw new Error('Invalid window state')
  }

  if (state.revision <= appliedRevision) {
    return
  }

  appliedRevision = state.revision
  $surfaceScreenLocked.set(state.screenLocked)
  $surfaceSpriteVisible.set(state.spriteVisible)
  $surfaceOpen.set(state.open)
  $surfaceOpenVisible.set(state.openVisible)
  $surfaceCompanion.set(state.companion)
  $surfaceMaximized.set(state.maximized)

  if ($surfaceRole.get() === 'main') {
    document.documentElement.dataset.maximized = String(state.maximized)
  }
}

export async function setSurfaceCompanion(preference: SurfaceCompanionPreference): Promise<void> {
  applySurfaceState(await awaitLocalIpc(shellApi().surface.setCompanion(preference)))
}

export async function reportCompanionVisibility(authSessionId: string, visible: boolean): Promise<void> {
  applySurfaceState(await awaitLocalIpc(shellApi().surface.companionVisibility({ authSessionId, visible })))
}

export async function requestOpenSurface(target: DesktopSurfaceOpenPayload = DEFAULT_NAVIGATION): Promise<boolean> {
  try {
    await awaitLocalIpc(shellApi().surface.open(target), 15000)

    return true
  } catch (error) {
    notifyError(error, getStrings().companion.menu.openMainWindow)

    return false
  }
}

export function controlWindow(action: 'close' | 'maximize' | 'minimize'): void {
  void awaitLocalIpc(shellApi().surface[action]()).catch(error =>
    notifyError(error, getStrings().common.operationFailed)
  )
}

export function hydrateSurfaces() {
  return watchWindowState(shellApi().surface, applySurfaceState)
}
