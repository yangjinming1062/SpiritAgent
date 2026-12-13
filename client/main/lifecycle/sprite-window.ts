import { type App, BrowserWindow, type Display, screen } from 'electron'

import { errorMessage } from '@runtime'

import { readRestPosition } from '../shared/sprite-position'
import { sameBounds } from '../shared/utils'

import { resetSpriteInput, sampleSpritePointer } from './sprite-input'
import type { ZoomPersistence } from './zoom-persistence'

interface SpriteWindowDeps {
  app: Pick<App, 'dock' | 'getPath' | 'isPackaged'>
  getAppIconPath: () => null | string
  getMainWindow: () => null | BrowserWindow
  isMac: boolean
  preloadPath: string
  rememberLog: (chunk: string) => void
  rendererUrlFor: (id: 'sprite', theme?: string) => string
  seedTheme: () => string | undefined
  setMainWindow: (win: null | BrowserWindow) => void
  spriteTransparent: boolean
  windowHandlers: { installStandardWindowHandlers: (win: BrowserWindow) => void }
  zoomPersistence: Pick<ZoomPersistence, 'restorePersistedZoomLevel'>
  installCloseInterceptor: (win: BrowserWindow) => void
}

export function createSpriteWindowFactory(deps: SpriteWindowDeps): {
  applySpriteBounds: (preferredOrigin?: { x: number; y: number }) => void
  createSpriteWindow: () => void
  syncSpriteToDisplay: (display: Display) => void
} {
  let boundsListenerInstalled = false

  function applySpriteBounds(preferredOrigin?: { x: number; y: number }): void {
    const mainWindow = deps.getMainWindow()

    if (!mainWindow || mainWindow.isDestroyed()) {
      return
    }

    // 贴住窗口当前覆盖的那块显示器（或启动时包含 preferredOrigin 的那块），不弹回主显示器；原显示器拔掉时 getDisplayMatching 回退到最近的那块。
    const base = preferredOrigin
      ? { height: 1, width: 1, x: preferredOrigin.x, y: preferredOrigin.y }
      : mainWindow.getBounds()

    const { workArea } = screen.getDisplayMatching(base)

    if (!sameBounds(mainWindow.getBounds(), workArea)) {
      mainWindow.setBounds(workArea)
    }
  }

  // 由 surfaces 在完整入口换屏时调用：精灵窗不在目标显示器时铺到其工作区。
  function syncSpriteToDisplay(display: Display): void {
    const mainWindow = deps.getMainWindow()

    if (!mainWindow || mainWindow.isDestroyed()) {
      return
    }

    if (!sameBounds(mainWindow.getBounds(), display.workArea)) {
      mainWindow.setBounds(display.workArea)
    }
  }

  function createSpriteWindow(): void {
    const icon = deps.getAppIconPath() || undefined

    const mainWindow = new BrowserWindow({
      alwaysOnTop: true,
      backgroundColor: '#00000000',
      frame: false,
      hasShadow: false,
      icon,
      height: 320,
      movable: false,
      resizable: false,
      show: false,
      skipTaskbar: true,
      // `type: 'panel'` 仅适用于 macOS（Cocoa NSPanel）；在 Win/Linux 上设置会输出 deprecation 警告。
      type: deps.isMac ? 'panel' : undefined,
      transparent: deps.spriteTransparent,
      webPreferences: {
        backgroundThrottling: false,
        contextIsolation: true,
        devTools: !deps.app.isPackaged,
        nodeIntegration: false,
        preload: deps.preloadPath,
        sandbox: true
      },
      width: 480
    })

    deps.setMainWindow(mainWindow)
    applySpriteBounds(readRestPosition(deps.app.getPath('userData'))?.origin)
    mainWindow.setIgnoreMouseEvents(true, { forward: deps.spriteTransparent })

    // floating 层保持置顶，同时让 macOS 输入法候选窗等系统浮层显示在精灵上方。
    mainWindow.setAlwaysOnTop(true, 'floating')

    // 显示、隐藏、焦点、崩溃或挂起都由主进程复位穿透；只有精灵窗渲染层能按真实指针重新捕获。
    const resetInput = (notify: boolean): void => {
      resetSpriteInput(mainWindow, { forward: deps.spriteTransparent, log: deps.rememberLog, notify })
    }

    mainWindow.on('hide', () => resetInput(false))
    mainWindow.on('show', () => resetInput(true))
    mainWindow.on('focus', () => sampleSpritePointer(mainWindow, deps.rememberLog))
    mainWindow.on('unresponsive', () => resetInput(false))
    mainWindow.on('responsive', () => resetInput(true))
    mainWindow.webContents.on('render-process-gone', () => resetInput(false))

    if (deps.isMac && icon) {
      deps.app.dock?.setIcon(icon)
    }

    if (!boundsListenerInstalled) {
      boundsListenerInstalled = true
      const update = () => applySpriteBounds()
      screen.on('display-metrics-changed', update)
      screen.on('display-removed', update)
      screen.on('display-added', update)
    }

    deps.windowHandlers.installStandardWindowHandlers(mainWindow)
    deps.installCloseInterceptor(mainWindow)

    mainWindow
      .loadURL(deps.rendererUrlFor('sprite', deps.seedTheme()))
      .catch(error => deps.rememberLog(`[sprite] loading renderer failed: ${errorMessage(error)}`))

    mainWindow.webContents.once('did-finish-load', () => {
      deps.zoomPersistence.restorePersistedZoomLevel(mainWindow)
      mainWindow.showInactive()
    })
  }

  return { applySpriteBounds, createSpriteWindow, syncSpriteToDisplay }
}
