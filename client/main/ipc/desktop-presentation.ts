import { type BrowserWindow, screen, type WebContents } from 'electron'

import type { PresentationMode, PresentationState } from '@ipc/contracts'

import { type MainIpc, scopedHandlers } from '../shared/ipc'
import { setWindowIgnoreMouseEvents } from '../shared/utils'

interface PresentationAccess {
  isDesktopSender: (sender: WebContents) => boolean
  isSpriteSender: (sender: WebContents) => boolean
  desktopWindow: (sender: WebContents) => BrowserWindow | null
  backgroundWindow: (sender: WebContents) => BrowserWindow | undefined
  assertSettings: (sender: WebContents) => void
  authenticated: () => boolean
}

interface PresentationOperations {
  getState: () => PresentationState
  requestAccessibility: () => Promise<PresentationState>
  setMode: (mode: PresentationMode, sender: WebContents) => Promise<PresentationState>
  setDisplay: (id: number, sender: WebContents) => Promise<PresentationState>
  setTrayLayout: (sender: WebContents, raw: unknown) => Promise<void>
  reportReady: () => void
  focus: (sender: WebContents, epoch: number) => Promise<boolean>
  heartbeat: () => void
  hostReady: () => void | Promise<void>
  setBackground: (sender: WebContents, raw: unknown) => Promise<void>
  backgroundReady: (win: BrowserWindow) => void
  acknowledgeBackground: (raw: unknown) => void
}

export function registerDesktopPresentationIpc(
  ipcMain: MainIpc,
  access: PresentationAccess,
  operations: PresentationOperations
): () => void {
  const { handle, dispose } = scopedHandlers(ipcMain)

  const assertDesktop = (sender: WebContents): void => {
    if (!access.isDesktopSender(sender)) {
      throw new Error('仅桌面入口允许此操作。')
    }
  }

  handle('spiritagent:presentation:set-ignore-mouse-events', (event, raw: unknown) => {
    const win = access.desktopWindow(event.sender)

    if (!win) {
      throw new Error('无效桌面鼠标捕获。')
    }

    setWindowIgnoreMouseEvents(win, raw)
  })
  handle('spiritagent:presentation:get-state', operations.getState)
  handle('spiritagent:presentation:request-accessibility', event => {
    access.assertSettings(event.sender)

    return operations.requestAccessibility()
  })
  handle('spiritagent:presentation:set-mode', (event, raw: unknown) => {
    access.assertSettings(event.sender)

    if (raw !== 'desktop' && raw !== 'window') {
      throw new Error('无效呈现方式。')
    }

    return operations.setMode(raw, event.sender)
  })
  handle('spiritagent:presentation:set-display', (event, id: unknown) => {
    access.assertSettings(event.sender)

    if (typeof id !== 'number' || !screen.getAllDisplays().some(display => display.id === id)) {
      throw new Error('显示器不可用。')
    }

    return operations.setDisplay(id, event.sender)
  })
  handle('spiritagent:presentation:report-ready', event => {
    if (!access.isDesktopSender(event.sender)) {
      throw new Error('无效桌面窗口。')
    }

    operations.reportReady()
  })
  handle('spiritagent:presentation:focus', (event, epoch: unknown) => {
    assertDesktop(event.sender)

    if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch)) {
      throw new Error('无效桌面代次。')
    }

    return operations.focus(event.sender, epoch)
  })
  handle('spiritagent:presentation:set-tray-layout', (event, raw: unknown) => {
    assertDesktop(event.sender)

    if (!access.authenticated()) {
      throw new Error('登录后才能调整系统托盘。')
    }

    return operations.setTrayLayout(event.sender, raw)
  })
  handle('spiritagent:presentation:heartbeat', event => {
    if (!access.isDesktopSender(event.sender)) {
      throw new Error('无效桌面心跳。')
    }

    operations.heartbeat()
  })
  handle('spiritagent:presentation:host-ready', event => {
    if (!access.isSpriteSender(event.sender)) {
      throw new Error('仅精灵宿主允许恢复桌面。')
    }

    return operations.hostReady()
  })
  handle('spiritagent:presentation:set-background', (event, raw: unknown) =>
    operations.setBackground(event.sender, raw)
  )
  handle('spiritagent:background:ready', event => {
    const win = access.backgroundWindow(event.sender)

    if (!win) {
      throw new Error('无效背景窗口。')
    }

    operations.backgroundReady(win)
  })
  handle('spiritagent:background:acknowledge', (event, raw: unknown) => {
    if (!access.backgroundWindow(event.sender)) {
      throw new Error('无效背景窗口。')
    }

    operations.acknowledgeBackground(raw)
  })

  return dispose
}
