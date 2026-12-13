import {
  type BrowserWindow,
  type IpcMainInvokeEvent,
  powerMonitor,
  type Rectangle,
  screen,
  type WebContents
} from 'electron'
// 主窗口生命周期与内嵌伙伴的实际可见资格。

import {
  DEFAULT_NAVIGATION,
  type DesktopSurfaceChangedEvent,
  type DesktopSurfaceOpenPayload,
  normalizeAppNavigation,
  type SurfaceCompanionPreference,
  type SurfaceCompanionState
} from '@ipc/contracts'
import { clamp } from '@runtime'

import { isRecord } from '../../../shared/is-record'
import { isSenderWindow } from '../security/ipc-trust'
import type { MainIpc } from '../shared/ipc'
import {
  broadcastToRenderers,
  createSerialQueue,
  isWindowShown,
  sameBounds,
  setWindowIgnoreMouseEvents
} from '../shared/utils'

import { PANEL_SIZE, parseCompanionPreference } from './surface-companion'

export interface SurfacesManager {
  beginLockProbe: () => (locked: boolean | null) => boolean
  closeSurface: () => Promise<void>
  getWindow: () => BrowserWindow | null
  isOpen: () => boolean
  isSurfaceSender: (sender: Pick<WebContents, 'id'>) => boolean
  minimizeWindow: (win: BrowserWindow) => void
  onWindowClosed: (win: BrowserWindow) => void
  onWindowLoading: (win: BrowserWindow) => void
  openSurface: (payload?: DesktopSurfaceOpenPayload) => Promise<void>
  restoreMainWindow: (payload: DesktopSurfaceOpenPayload) => Promise<void>
  publishSpriteVisibility: () => void
  registerIpcHandlers: (deps: { ipcMain: MainIpc }) => void
  toggleMaximizeWindow: (win: BrowserWindow) => void
  toggleSurface: (payload?: DesktopSurfaceOpenPayload) => Promise<void>
  /** 跟随锁屏与显示器变化，须在 app ready 后调用一次。 */
  watchSystemEvents: () => void
}

interface SurfacesManagerOptions {
  onScreenLockChanged: (locked: boolean) => void
  authIdentity: () => string | null
  createWindow: (payload?: DesktopSurfaceOpenPayload) => Promise<BrowserWindow>
  getCompanionPreference: () => SurfaceCompanionPreference
  getSpriteWindow: () => BrowserWindow | null
  isQuitting: () => boolean
  isPreferencesSender: (sender: WebContents) => boolean
  routeToDesktop: (payload: DesktopSurfaceOpenPayload) => boolean
  prepareWindow: (win: BrowserWindow, payload: DesktopSurfaceOpenPayload) => Promise<void>
  navigateWindow: (win: BrowserWindow, payload: DesktopSurfaceOpenPayload) => Promise<void> | void
  saveCompanionPreference: (preference: SurfaceCompanionPreference) => Promise<void>
  rememberLog: (chunk: string) => void
  syncSpriteToDisplay: (display: Electron.Display) => void
}

interface SurfaceWindowState {
  win: BrowserWindow
  minimizing: boolean
  normalBounds: Rectangle | null
  call: { bounds: Rectangle; maximized: boolean } | null
  maximizeOnShow: boolean
  displayId?: number
  syncTimer?: ReturnType<typeof setTimeout>
}

function windowBounds(win: BrowserWindow): Rectangle {
  return process.platform === 'win32' ? win.getContentBounds() : win.getBounds()
}

function fitWindowBounds(bounds: Rectangle, area: Rectangle): Rectangle {
  const width = Math.min(area.width, Math.max(PANEL_SIZE.minWidth, bounds.width))
  const height = Math.min(area.height, Math.max(PANEL_SIZE.minHeight, bounds.height))

  return {
    width,
    height,
    x: clamp(bounds.x, area.x, area.x + area.width - width),
    y: clamp(bounds.y, area.y, area.y + area.height - height)
  }
}

function callWindowBounds(area: Rectangle): Rectangle {
  const width = Math.min(420, Math.max(1, area.width - 32))
  const height = Math.min(760, Math.max(1, area.height - 32))

  return {
    width,
    height,
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2)
  }
}

function applyWindowBounds(win: BrowserWindow, bounds: Rectangle, call = false): void {
  const minWidth = Math.min(call ? 320 : PANEL_SIZE.minWidth, bounds.width)
  const minHeight = Math.min(call ? 480 : PANEL_SIZE.minHeight, bounds.height)
  const [width, height] = win.getMinimumSize()

  if (width !== minWidth || height !== minHeight) {
    win.setMinimumSize(minWidth, minHeight)
  }

  if (sameBounds(windowBounds(win), bounds)) {
    return
  }

  if (process.platform === 'win32') {
    win.setContentBounds(bounds)
  } else {
    win.setBounds(bounds)
  }
}

export function createSurfacesManager(options: SurfacesManagerOptions): SurfacesManager {
  let surfaceWindow: SurfaceWindowState | null = null
  let loadingWindow: BrowserWindow | null = null
  let surfaceOpen = false
  const withMutex = createSerialQueue()
  let systemLocked = false
  let screenLocked = false
  let lockRevision = 0
  let stateRevision = 0
  let lastPublishedState = ''
  let companionVisibility: { senderId: number; authSessionId: string; visible: boolean } | null = null

  function findSurfaceWindow(win: BrowserWindow | null): SurfaceWindowState | undefined {
    return surfaceWindow && surfaceWindow.win === win ? surfaceWindow : undefined
  }

  function isCurrentWindow(surface: SurfaceWindowState): boolean {
    return surfaceWindow === surface && !surface.win.isDestroyed()
  }

  function refreshWindowGeometry() {
    const layout = surfaceWindow

    if (!layout || !isCurrentWindow(layout) || layout.win.isMinimized() || layout.win.isMaximized()) {
      return
    }

    const { win, call, normalBounds } = layout
    const current = windowBounds(win)
    const area = screen.getDisplayMatching(current).workArea
    const target = call ? callWindowBounds(area) : normalBounds ? area : fitWindowBounds(current, area)
    applyWindowBounds(win, target, !!call)
  }

  function setCallLayout(win: BrowserWindow, active: boolean): void {
    const layout = findSurfaceWindow(win)

    if (!layout || win.isDestroyed()) {
      return
    }

    if (active) {
      if (layout.call || layout.minimizing || !isWindowShown(win)) {
        return
      }

      const maximized = win.isMaximized()
      const current = windowBounds(win)
      layout.call = { bounds: maximized ? win.getNormalBounds() : current, maximized }

      try {
        if (maximized) {
          win.unmaximize()
        }

        applyWindowBounds(win, callWindowBounds(screen.getDisplayMatching(current).workArea), true)
      } catch (error) {
        setCallLayout(win, false)
        throw error
      }
    } else {
      const call = layout.call

      if (!call) {
        return
      }

      if (win.isMaximized()) {
        win.unmaximize()
      }

      const area = screen.getDisplayMatching(call.bounds).workArea
      applyWindowBounds(win, layout.normalBounds ? area : fitWindowBounds(call.bounds, area))
      layout.call = null

      // 原生 maximize 可能把隐藏或最小化的窗口重新带到前台。
      if (call.maximized) {
        if (isWindowShown(win)) {
          win.maximize()
        } else {
          layout.maximizeOnShow = true
        }
      }
    }

    publish()
  }

  function companionState(): SurfaceCompanionState {
    const preference = options.getCompanionPreference()
    const layout = surfaceWindow
    const win = layout?.win
    const isOpen = surfaceOpen && !!win && !win.isDestroyed()
    const isActive = isOpen && win.isVisible()
    const minimized = isOpen && (win.isMinimized() || !!layout?.minimizing)

    const rendered =
      isOpen &&
      companionVisibility?.senderId === win?.webContents.id &&
      companionVisibility?.authSessionId === options.authIdentity() &&
      companionVisibility?.visible === true

    const hiddenReason = minimized
      ? 'minimized'
      : !isActive
        ? 'window-hidden'
        : screenLocked
          ? 'screen-locked'
          : !rendered
            ? 'layout'
            : null

    return { hiddenReason, preference, visible: preference.enabled && hiddenReason === null }
  }

  function snapshot(): DesktopSurfaceChangedEvent {
    const openWindow = surfaceOpen ? surfaceWindow?.win : null

    return {
      companion: companionState(),
      maximized:
        !!openWindow &&
        !openWindow.isDestroyed() &&
        !surfaceWindow?.call &&
        (!!surfaceWindow?.normalBounds || openWindow.isMaximized()),
      open: surfaceOpen,
      openVisible: !surfaceWindow?.minimizing && isWindowShown(openWindow),
      revision: stateRevision,
      screenLocked,
      spriteVisible: isWindowShown(options.getSpriteWindow())
    }
  }

  function publish(): void {
    const state = snapshot()
    const signature = JSON.stringify({ ...state, revision: 0 })

    if (signature === lastPublishedState) {
      return
    }

    lastPublishedState = signature
    state.revision = ++stateRevision
    broadcastToRenderers('spiritagent:surface:changed', state)
  }

  function registerSurfaceWindow(win: BrowserWindow): SurfaceWindowState {
    const layout: SurfaceWindowState = { win, minimizing: false, normalBounds: null, call: null, maximizeOnShow: false }
    surfaceWindow = layout

    if (loadingWindow === win) {
      loadingWindow = null
    }

    const onHidden = () => {
      setCallLayout(win, false)
      publish()
    }

    const onShown = () => {
      if (!isCurrentWindow(layout)) {
        return
      }

      layout.minimizing = false
      refreshWindowGeometry()

      if (layout.maximizeOnShow) {
        layout.maximizeOnShow = false
        win.maximize()
      }

      publish()
    }

    win.on('show', onShown)
    win.on('restore', onShown)
    win.on('hide', onHidden)
    win.on('minimize', onHidden)
    win.on('maximize', publish)
    win.on('unmaximize', publish)

    const resetRendererState = (): void => {
      if (isCurrentWindow(layout)) {
        companionVisibility = null
        setCallLayout(win, false)
        publish()
      }
    }

    win.webContents.on('render-process-gone', resetRendererState)
    win.webContents.on('did-start-loading', resetRendererState)

    function releaseExpandedLayout() {
      if (layout.normalBounds && !layout.call) {
        layout.normalBounds = null
        publish()
      }
    }

    function scheduleSync() {
      if (surfaceOpen && !layout.syncTimer) {
        layout.syncTimer = setTimeout(() => syncDisplay(layout), 16)
      }
    }

    win.on('will-move', releaseExpandedLayout)
    win.on('will-resize', releaseExpandedLayout)
    win.on('move', scheduleSync)
    win.on('resize', scheduleSync)

    return layout
  }

  function syncDisplay(layout: SurfaceWindowState): void {
    clearTimeout(layout.syncTimer)
    layout.syncTimer = undefined

    if (surfaceOpen && isCurrentWindow(layout)) {
      const display = screen.getDisplayMatching(layout.win.getBounds())

      if (layout.displayId !== display.id) {
        options.syncSpriteToDisplay(display)
        layout.displayId = display.id
      }
    }
  }

  const onWindowClosed = (win: BrowserWindow): void => {
    if (loadingWindow === win) {
      loadingWindow = null
    }

    const layout = surfaceWindow

    if (layout?.win !== win) {
      return
    }

    clearTimeout(layout.syncTimer)
    companionVisibility = null
    surfaceWindow = null

    if (surfaceOpen) {
      surfaceOpen = false
      restoreSpriteWindow()
      publish()
    }
  }

  const onWindowLoading = (win: BrowserWindow): void => {
    if (
      (surfaceWindow && !surfaceWindow.win.isDestroyed() && surfaceWindow.win !== win) ||
      (loadingWindow && !loadingWindow.isDestroyed() && loadingWindow !== win)
    ) {
      throw new Error('主窗口已存在。')
    }

    loadingWindow = win
  }

  function restoreSpriteWindow(): void {
    const sprite = options.getSpriteWindow()

    if (!options.isQuitting() && sprite && !sprite.isDestroyed()) {
      sprite.showInactive()
    }
  }

  function internalClose(): void {
    if (!surfaceOpen) {
      return
    }

    const layout = surfaceWindow

    if (layout && isCurrentWindow(layout)) {
      syncDisplay(layout)
      layout.displayId = undefined
      layout.win.hide()
    }

    surfaceOpen = false
    restoreSpriteWindow()
    publish()
  }

  function present(mode: 'open' | 'toggle' | 'restore', payload?: DesktopSurfaceOpenPayload): Promise<void> {
    const identity = options.authIdentity()

    return withMutex(async () => {
      function assertCurrent() {
        if (!identity || options.authIdentity() !== identity || options.isQuitting()) {
          throw new Error('当前账户状态已变化，无法打开主窗口。')
        }
      }

      assertCurrent()

      if (mode !== 'restore' && options.routeToDesktop(payload ?? DEFAULT_NAVIGATION)) {
        return
      }

      const shown = surfaceOpen && isWindowShown(surfaceWindow?.win)

      if (mode === 'toggle' && shown) {
        internalClose()

        return
      }

      const layout =
        surfaceWindow && isCurrentWindow(surfaceWindow)
          ? surfaceWindow
          : registerSurfaceWindow(await options.createWindow(payload))

      const { win } = layout

      function checkWindow() {
        assertCurrent()

        if (!isCurrentWindow(layout) || win.webContents.isDestroyed()) {
          onWindowClosed(win)
          throw new Error('主窗口已关闭，未能完成界面交接。')
        }
      }

      checkWindow()

      if (payload) {
        await options.prepareWindow(win, payload)
        checkWindow()

        if (payload.focus.page !== 'chat' || payload.focus.sessionId || payload.focus.messageKey) {
          await options.navigateWindow(win, payload)
          checkWindow()
        }
      }

      if (!shown) {
        if (win.isMinimized()) {
          win.restore()
        }

        win.show()
        surfaceOpen = true
        const sprite = options.getSpriteWindow()

        if (sprite && !sprite.isDestroyed()) {
          sprite.hide()
        }

        syncDisplay(layout)
        publish()
      }

      win.focus()
    })
  }

  const closeSurface = (): Promise<void> => withMutex(internalClose)

  const minimizeWindow = (win: BrowserWindow): void => {
    if (win.isDestroyed()) {
      return
    }

    const layout = findSurfaceWindow(win)

    if (layout) {
      layout.minimizing = true
      publish()
    }

    try {
      win.minimize()
    } catch (error) {
      if (layout) {
        layout.minimizing = false
        publish()
      }

      throw error
    }
  }

  const toggleMaximizeWindow = (win: BrowserWindow): void => {
    const layout = findSurfaceWindow(win)

    if (win.isDestroyed() || layout?.call) {
      return
    }

    // Windows 透明窗的原生展开状态不可靠，展开期间保留还原矩形。
    if (process.platform === 'win32' && layout) {
      const current = win.getContentBounds()
      const normal = layout.normalBounds
      const area = screen.getDisplayMatching(normal ?? current).workArea
      applyWindowBounds(win, normal ? fitWindowBounds(normal, area) : area)
      layout.normalBounds = normal ? null : current
      publish()
    } else if (win.isMaximized()) {
      win.unmaximize()
    } else {
      win.maximize()
    }
  }

  const isSurfaceSender = (sender: Pick<WebContents, 'id'>): boolean =>
    isSenderWindow(sender, surfaceWindow?.win) || isSenderWindow(sender, loadingWindow)

  function setScreenLocked(locked: boolean) {
    if (screenLocked !== locked) {
      screenLocked = locked
      options.onScreenLockChanged(locked)
      publish()
    }
  }

  function setSystemLock(locked: boolean) {
    lockRevision++
    systemLocked = locked
    setScreenLocked(locked)
  }

  // 探针只能补充锁屏信号，不能撤销系统锁屏或覆盖期间到达的更新。
  function beginLockProbe() {
    const revision = ++lockRevision

    return (locked: boolean | null) => {
      if (revision !== lockRevision || locked === null) {
        return false
      }

      setScreenLocked(systemLocked || locked)

      return !screenLocked
    }
  }

  const watchSystemEvents = (): void => {
    const syncScreenLocked = (): void => setSystemLock(powerMonitor.getSystemIdleState(1) === 'locked')

    syncScreenLocked()
    powerMonitor.on('lock-screen', () => setSystemLock(true))
    powerMonitor.on('unlock-screen', () => setSystemLock(false))
    powerMonitor.on('resume', syncScreenLocked)
    screen.on('display-added', refreshWindowGeometry)
    screen.on('display-removed', refreshWindowGeometry)
    screen.on('display-metrics-changed', refreshWindowGeometry)
  }

  const registerIpcHandlers = ({ ipcMain }: { ipcMain: MainIpc }): void => {
    function resolveWindow({ sender }: IpcMainInvokeEvent): BrowserWindow {
      const win = surfaceWindow?.win ?? loadingWindow

      if (!win || !isSenderWindow(sender, win)) {
        throw new Error('无效主窗口。')
      }

      return win
    }

    ipcMain.handle('spiritagent:surface:open', (_event, payload: unknown) =>
      present('open', normalizeAppNavigation(payload))
    )
    ipcMain.handle('spiritagent:surface:close', () => closeSurface())
    ipcMain.handle('spiritagent:surface:minimize', event => minimizeWindow(resolveWindow(event)))
    ipcMain.handle('spiritagent:surface:maximize', event => toggleMaximizeWindow(resolveWindow(event)))
    ipcMain.handle('spiritagent:surface:call-layout', (event, payload: unknown) => {
      const active = isRecord(payload) ? payload.active : undefined

      if (typeof active !== 'boolean') {
        throw new Error('无效通话窗口布局。')
      }

      return withMutex(() => setCallLayout(resolveWindow(event), active))
    })
    ipcMain.handle('spiritagent:surface:set-ignore-mouse-events', (event, payload: unknown) =>
      setWindowIgnoreMouseEvents(resolveWindow(event), payload)
    )
    ipcMain.handle('spiritagent:surface:get-state', () => snapshot())
    ipcMain.handle('spiritagent:surface:companion-visibility', (event, payload: unknown) => {
      const identity = options.authIdentity()

      if (
        !isSurfaceSender(event.sender) ||
        !payload ||
        typeof payload !== 'object' ||
        !identity ||
        !('authSessionId' in payload) ||
        payload.authSessionId !== identity ||
        !('visible' in payload) ||
        typeof payload.visible !== 'boolean'
      ) {
        throw new Error('Invalid companion visibility or surface sender')
      }

      companionVisibility = { senderId: event.sender.id, authSessionId: identity, visible: payload.visible }
      publish()

      return snapshot()
    })
    ipcMain.handle('spiritagent:surface:set-companion', (event, raw: unknown) =>
      withMutex(async () => {
        const preference = parseCompanionPreference(raw)

        if ((!isSurfaceSender(event.sender) && !options.isPreferencesSender(event.sender)) || !preference) {
          throw new Error('Invalid companion preference or surface sender')
        }

        await options.saveCompanionPreference(preference)

        publish()

        return snapshot()
      })
    )
  }

  options.rememberLog('[surfaces] manager ready')

  return {
    beginLockProbe,
    closeSurface,
    getWindow: () => {
      if (surfaceWindow && !surfaceWindow.win.isDestroyed()) {
        return surfaceWindow.win
      }

      return loadingWindow && !loadingWindow.isDestroyed() ? loadingWindow : null
    },
    isOpen: () => surfaceOpen,
    isSurfaceSender,
    minimizeWindow,
    onWindowClosed,
    onWindowLoading,
    openSurface: payload => present('open', payload),
    restoreMainWindow: payload => present('restore', payload),
    publishSpriteVisibility: publish,
    registerIpcHandlers,
    toggleMaximizeWindow,
    toggleSurface: payload => present('toggle', payload),
    watchSystemEvents
  }
}
