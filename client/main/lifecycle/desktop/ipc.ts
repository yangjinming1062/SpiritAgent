import type { WebContents } from 'electron'

import type { PresentationMode, PresentationState } from '@ipc/contracts'

import { registerDesktopPresentationIpc } from '../../ipc/desktop-presentation'
import type { MainIpc } from '../../shared/ipc'
import { sendToWindow } from '../../shared/utils'
import type { createDesktopBackgroundRuntime } from '../desktop-background-runtime'
import type { createDesktopHealth } from '../desktop-health'
import type { createDesktopHost } from '../desktop-host'
import type { createDesktopWindows } from '../desktop-windows'

import type { createDesktopAvatarOrbit } from './avatar-orbit'

interface DesktopIpcRuntime {
  windows: ReturnType<typeof createDesktopWindows>
  background: ReturnType<typeof createDesktopBackgroundRuntime>
  avatarOrbit: ReturnType<typeof createDesktopAvatarOrbit>
  health: ReturnType<typeof createDesktopHealth>
  native: ReturnType<typeof createDesktopHost>
  authenticated: () => boolean
  isSpriteSender: (sender: WebContents) => boolean
  hostReady: () => void | Promise<void>
  snapshot: () => PresentationState
  setMode: (mode: PresentationMode, sender?: WebContents) => Promise<PresentationState>
  setDisplay: (id: number, sender: WebContents) => Promise<PresentationState>
  setTrayLayout: (sender: WebContents, raw: unknown) => Promise<void>
  captureDesktopEligibility: (sender: WebContents, epoch?: number) => () => boolean
  assertDesktop: (sender: WebContents) => void
  assertSettings: (sender: WebContents) => void
  serial: <T>(task: () => Promise<T>) => Promise<T>
  publish: () => void
}

/** 桌面 IPC 注册表：只做通道到装配根命令的映射。 */
export function registerDesktopIpc(ipcMain: MainIpc, runtime: DesktopIpcRuntime): () => void {
  const { windows, background, health, native } = runtime

  const disposePresentation = registerDesktopPresentationIpc(
    ipcMain,
    {
      isDesktopSender: windows.isDesktopSender,
      isSpriteSender: runtime.isSpriteSender,
      desktopWindow: sender => (windows.isDesktopSender(sender) ? windows.getInteractive() : null),
      backgroundWindow: windows.getBackgroundWindow,
      assertSettings: runtime.assertSettings,
      authenticated: runtime.authenticated
    },
    {
      getState: runtime.snapshot,
      setMode: runtime.setMode,
      setDisplay: runtime.setDisplay,
      setTrayLayout: runtime.setTrayLayout,
      requestAccessibility: async () => {
        native.requestAccessibility()
        runtime.publish()

        return runtime.snapshot()
      },
      reportReady: () => {
        const main = windows.getInteractive()

        if (main) {
          windows.reportReady(main)
        }

        health.heartbeat()
      },
      focus: (sender, epoch) => {
        const eligible = runtime.captureDesktopEligibility(sender, epoch)

        return runtime.serial(async () => {
          runtime.assertDesktop(sender)

          if (!eligible()) {
            return false
          }

          return native.focus(windows.getInteractive()!.getNativeWindowHandle(), eligible)
        })
      },
      heartbeat: health.heartbeat,
      hostReady: runtime.hostReady,
      setBackground: background.set,
      backgroundReady: win => {
        sendToWindow(win, 'spiritagent:background:media', background.getState())
        windows.reportReady(win)
      },
      acknowledgeBackground: background.acknowledge
    }
  )

  const disposeOrbit = runtime.avatarOrbit.register(ipcMain)

  return () => {
    disposeOrbit()
    disposePresentation()
  }
}
