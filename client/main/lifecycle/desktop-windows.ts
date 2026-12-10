import { app, BrowserWindow, screen, type WebContents } from 'electron'

import { IPC } from '@ipc/contracts'

import { isSenderWindow } from '../security/ipc-trust'
import { sendToWindow } from '../shared/utils'

export type DesktopWindowRole = 'desktop' | 'desktop-background'

interface DesktopWindowsOptions {
  preloadPath: string
  backgroundPreloadPath: string
  rendererUrlFor: (role: DesktopWindowRole, theme?: string) => string
  seedTheme: () => string | undefined
  installWindowHandlers: (win: BrowserWindow, options?: { reloadOnCrash?: boolean }) => void
  lockZoom: (win: BrowserWindow) => void
  onInteraction: () => void
  onFailure: (reason: string) => void
}

interface DesktopWindow {
  win: BrowserWindow
  bounds: Electron.Rectangle
  inputGeneration: number
  blurGeneration: number
  loading?: { ready: () => void; cancel: (error: Error) => void }
}

// 桌面窗口、原生边界与页面就绪等待使用同一所有者，模式协调方先恢复系统再销毁。
export function createDesktopWindows(options: DesktopWindowsOptions) {
  const surfaces = new Map<DesktopWindowRole, DesktopWindow>()

  function findWindow(win: BrowserWindow): DesktopWindow | undefined {
    for (const surface of surfaces.values()) {
      if (surface.win === win) {
        return surface
      }
    }
  }

  function trackInactivePointer(win: BrowserWindow, fail: (reason: string) => void): void {
    let previous: { x: number; y: number } | undefined
    let sentAt = 0

    const sample = (): void => {
      if (win.isDestroyed() || !win.isVisible() || win.isFocused()) {
        previous = undefined

        return
      }

      try {
        const cursor = screen.getCursorScreenPoint()
        const bounds = win.getContentBounds()
        const point = { x: cursor.x - bounds.x, y: cursor.y - bounds.y }
        const now = Date.now()

        if (previous && point.x === previous.x && point.y === previous.y && now - sentAt < 100) {
          return
        }

        previous = point
        sentAt = now
        sendToWindow(win, IPC.event.presentationPointerPosition, point)
      } catch (error) {
        clearInterval(timer)
        fail(`桌面指针读取失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }

    // Chromium 会过滤普通层窗口失焦后的 mousemove；只补充坐标，仍由原区域探针决定捕获。
    const timer = setInterval(sample, 16)
    timer.unref()
    win.on('blur', sample)
    win.on('show', sample)
    win.once('closed', () => clearInterval(timer))
  }

  function makeWindow(display: Electron.Display, role: DesktopWindowRole): BrowserWindow {
    if (surfaces.has(role)) {
      throw new Error('桌面表面已创建。')
    }

    const primary = role !== 'desktop-background'

    const win = new BrowserWindow({
      ...display.bounds,
      frame: false,
      thickFrame: false,
      show: false,
      // macOS 表面覆盖完整屏幕；交互层首击即响应，背景不取得键盘焦点。
      ...(process.platform === 'darwin'
        ? { enableLargerThanScreen: true, acceptFirstMouse: primary, focusable: primary }
        : {}),
      skipTaskbar: true,
      resizable: false,
      fullscreenable: false,
      hasShadow: false,
      backgroundColor: primary ? '#00000000' : '#111827',
      transparent: primary,
      title: role === 'desktop' ? '唤生桌面' : '唤生背景',
      webPreferences: {
        preload: primary ? options.preloadPath : options.backgroundPreloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        zoomFactor: 1,
        devTools: !app.isPackaged
      }
    })

    // 初始化处理器失败时，恢复方也必须能找到并销毁已创建的原生窗口。
    const surface: DesktopWindow = { win, bounds: { ...display.bounds }, inputGeneration: 0, blurGeneration: 0 }
    surfaces.set(role, surface)

    function fail(reason: string): void {
      if (surfaces.get(role) === surface) {
        surface.loading?.cancel(new Error(reason))
        options.onFailure(reason)
      }
    }

    options.lockZoom(win)

    win.setBounds(display.bounds)
    win.setIgnoreMouseEvents(true, primary ? { forward: true } : undefined)

    win.webContents.on('render-process-gone', (_event, details) => fail(`桌面渲染进程已退出：${details.reason}`))
    win.on('unresponsive', () => fail('桌面暂时无响应，已恢复系统桌面。'))

    if (primary) {
      if (process.platform === 'darwin') {
        trackInactivePointer(win, fail)
      }

      const inputInteraction = (): void => {
        surface.inputGeneration += 1
        options.onInteraction()
      }

      win.webContents.on('before-input-event', (_event, input) => {
        if (input.type === 'keyDown') {
          inputInteraction()
        }
      })
      win.webContents.on('before-mouse-event', (_event, input) => {
        if (input.type === 'mouseDown' || input.type === 'mouseWheel') {
          inputInteraction()
        }
      })
      win.on('blur', () => {
        surface.blurGeneration += 1
      })

      // 桌面崩溃保持崩溃态直至 leave 销毁，不走共享 reload 恢复。
      options.installWindowHandlers(win, { reloadOnCrash: false })
      const expected = new URL(options.rendererUrlFor(role))

      const guardNavigation = (event: Electron.Event, url: string): void => {
        try {
          const target = new URL(url)

          if (
            target.protocol === expected.protocol &&
            target.host === expected.host &&
            target.pathname === expected.pathname
          ) {
            return
          }
        } catch {
          /* 不可信导航不能继承桌面能力。 */
        }

        event.preventDefault()
      }

      win.webContents.on('will-navigate', guardNavigation)
      win.webContents.on('will-redirect', guardNavigation)
    } else {
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      win.webContents.on('will-navigate', event => event.preventDefault())
      win.webContents.on('will-redirect', event => event.preventDefault())
    }

    win.on('closed', () => fail('桌面窗口已关闭，已恢复系统桌面。'))

    return win
  }

  async function loadWindow(win: BrowserWindow, role: DesktopWindowRole): Promise<void> {
    const surface = surfaces.get(role)

    if (!surface || surface.win !== win || surface.loading || win.isDestroyed()) {
      throw new Error('桌面表面无法加载。')
    }

    let timer: ReturnType<typeof setTimeout> | undefined

    try {
      await new Promise<void>((resolve, reject) => {
        const ready = new Promise<void>(acknowledge => {
          surface.loading = { ready: acknowledge, cancel: reject }
        })

        timer = setTimeout(() => reject(new Error('桌面界面准备超时。')), 15_000)
        void Promise.all([ready, win.loadURL(options.rendererUrlFor(role, options.seedTheme()))]).then(() => {
          resolve()
        }, reject)
      })
    } finally {
      clearTimeout(timer)
      surface.loading = undefined
    }
  }

  function invalidateReady(reason: string): void {
    for (const surface of surfaces.values()) {
      surface.loading?.cancel(new Error(reason))
    }
  }

  function destroy(): void {
    invalidateReady('桌面窗口已释放。')
    const owned = [...surfaces.values()].reverse()
    surfaces.clear()

    for (const { win } of owned) {
      if (!win.isDestroyed()) {
        win.destroy()
      }
    }
  }

  // 桌面表面必须覆盖交互屏，否则底栏会错开原生托盘槽位。
  function enforceDisplayBounds(win: BrowserWindow): boolean {
    const display = findWindow(win)?.bounds

    if (!display || win.isDestroyed()) {
      return false
    }

    const current = win.getBounds()
    // DIP 往返会向外取整，1~2 DIP 的差异不是系统压缩，不能据此反复重设窗口。
    const tolerance = 2

    const covered =
      current.x <= display.x + tolerance &&
      current.y <= display.y + tolerance &&
      current.x + current.width >= display.x + display.width - tolerance &&
      current.y + current.height >= display.y + display.height - tolerance

    if (covered) {
      return false
    }

    win.setBounds(display)

    return true
  }

  function captureInteraction(sender: Pick<WebContents, 'id'>, requireFocusHistory = true): () => boolean {
    const surface = surfaces.get('desktop')

    if (!surface || !isSenderWindow(sender, surface.win)) {
      return () => false
    }

    const { blurGeneration, inputGeneration } = surface

    return () =>
      surfaces.get('desktop') === surface &&
      isSenderWindow(sender, surface.win) &&
      surface.inputGeneration === inputGeneration &&
      (!requireFocusHistory || surface.blurGeneration === blurGeneration)
  }

  return {
    getInteractive: () => surfaces.get('desktop')?.win ?? null,
    getBackground: () => surfaces.get('desktop-background')?.win ?? null,
    getBounds: (win: BrowserWindow) => findWindow(win)?.bounds,
    enforceDisplayBounds,
    isDesktopSender: (sender: Pick<WebContents, 'id'>) => isSenderWindow(sender, surfaces.get('desktop')?.win),
    captureInteraction,
    getBackgroundWindow: (sender: Pick<WebContents, 'id'>) => {
      const win = surfaces.get('desktop-background')?.win

      return isSenderWindow(sender, win) ? win : undefined
    },
    createInteractive: (display: Electron.Display) => makeWindow(display, 'desktop'),
    createBackground: (display: Electron.Display) => makeWindow(display, 'desktop-background'),
    load: loadWindow,
    reportReady: (win: BrowserWindow) => findWindow(win)?.loading?.ready(),
    invalidateReady,
    destroy
  }
}
