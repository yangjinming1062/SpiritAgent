import type { BrowserWindow, Screen, WebContents } from 'electron'

import { type DesktopSpritePosition, SPRITE_SCALE_LIMITS } from '@ipc/contracts'
import { errorMessage } from '@runtime'

import { isSenderWindow } from '../security/ipc-trust'
import type { MainIpc } from '../shared/ipc'
import { readRestPosition, spriteCursor, spritePositionPath } from '../shared/sprite-position'
import {
  broadcastToRenderers,
  createPreferenceWriter,
  hideAndSkipTaskbar,
  isFiniteNumber,
  sendToWindow,
  setWindowIgnoreMouseEvents
} from '../shared/utils'

interface SpriteIpcDeps {
  getSpriteWindow: () => BrowserWindow | null | undefined
  stageAvailable: () => boolean
  isSettingsSender: (sender: WebContents) => boolean
  getUserDataDir: () => string
  log: (chunk: string) => void
  screen: Screen
}

export function registerSpriteIpc({ deps, ipcMain }: { deps: SpriteIpcDeps; ipcMain: MainIpc }): void {
  const { getSpriteWindow, getUserDataDir, log, screen } = deps

  const writePosition = createPreferenceWriter(() => spritePositionPath(getUserDataDir()))

  ipcMain.handle('spiritagent:sprite:reset-position', event => {
    const sprite = getSpriteWindow()

    if (
      !deps.stageAvailable() ||
      !deps.isSettingsSender(event.sender) ||
      !sprite ||
      sprite.isDestroyed() ||
      sprite.webContents.isDestroyed()
    ) {
      throw new Error('精灵窗口暂时不可用。')
    }

    sendToWindow(sprite, 'spiritagent:tray:reset-position')
  })

  ipcMain.handle('spiritagent:sprite:set-default-scale', (event, payload: unknown) => {
    const scale = (payload as { scale?: unknown } | null | undefined)?.scale

    if (
      (!deps.isSettingsSender(event.sender) && !isSenderWindow(event.sender, getSpriteWindow())) ||
      !isFiniteNumber(scale) ||
      scale < SPRITE_SCALE_LIMITS.min ||
      scale > SPRITE_SCALE_LIMITS.max
    ) {
      throw new Error('无效精灵比例。')
    }

    broadcastToRenderers('spiritagent:sprite:default-scale-changed', { scale })
  })

  ipcMain.handle('spiritagent:sprite:hide', () => hideAndSkipTaskbar(getSpriteWindow()))

  ipcMain.handle('spiritagent:sprite:set-ignore-mouse-events', (event, raw: unknown) => {
    const win = getSpriteWindow()

    if (!win || !isSenderWindow(event.sender, win)) {
      throw new Error('无效精灵窗口。')
    }

    setWindowIgnoreMouseEvents(win, raw)
  })

  ipcMain.handle('spiritagent:sprite:get-position', () => readRestPosition(getUserDataDir()))

  ipcMain.handle('spiritagent:sprite:set-position', async (event, payload?: DesktopSpritePosition) => {
    const win = getSpriteWindow()

    if (
      !win ||
      !deps.stageAvailable() ||
      !isSenderWindow(event.sender, win) ||
      !payload ||
      !isFiniteNumber(payload.x) ||
      !isFiniteNumber(payload.y)
    ) {
      throw new Error('无效精灵位置。')
    }

    const { x, y } = win.getContentBounds()

    try {
      await writePosition({ x: payload.x, y: payload.y, origin: { x, y } })
    } catch (error) {
      log(`[sprite] saving rest position failed: ${errorMessage(error)}`)
      throw new Error('精灵位置未能保存。')
    }
  })

  ipcMain.handle('spiritagent:sprite:move-to-cursor-display', event => {
    const win = getSpriteWindow()

    if (!win || !deps.stageAvailable() || !isSenderWindow(event.sender, win)) {
      return null
    }

    const cursor = screen.getCursorScreenPoint()
    const target = screen.getDisplayNearestPoint(cursor)

    if (target.id === screen.getDisplayMatching(win.getBounds()).id) {
      return null
    }

    const from = spriteCursor(win, cursor)
    win.setBounds(target.workArea)

    return { from, to: spriteCursor(win, cursor) }
  })
}
