import { BrowserWindow, type IpcMain, type IpcMainInvokeEvent, screen, type WebContents } from 'electron'

import { IPC } from '@ipc/contracts'
import { errorMessage } from '@runtime'

import { isRecord } from '../../../../shared/is-record'
import {
  AVATAR_ORBIT_APPS,
  type AvatarOrbitAction,
  avatarOrbitContains,
  type AvatarOrbitFrame,
  type AvatarOrbitGeometry,
  avatarOrbitMenuCorridor,
  type AvatarOrbitNotice,
  type AvatarOrbitRequest,
  type AvatarOrbitView,
  getAvatarOrbitLayout,
  isAvatarOrbitApp
} from '../../../shared/desktop-avatar-orbit'
import { DESKTOP_LAYOUT } from '../../../shared/desktop-layout'
import { SPIRITAGENT_UI_THEMES } from '../../../shared/ipc/contracts/desktop'
import { isSenderWindow } from '../../security/ipc-trust'
import { isFiniteNumber, sendToWindow } from '../../shared/utils'

const LOAD_TIMEOUT = 5_000
const SHOW_TIMEOUT = 2_000
const POINTER_INTERVAL = 16

interface OrbitOptions {
  preloadPath: string
  url: () => string
  displayBounds: () => Electron.Rectangle | undefined
  captureEligibility: (sender: WebContents, epoch: number) => () => boolean
  activate: (win: BrowserWindow, eligible: () => boolean) => void
  onInteraction: () => void
  log: (message: string) => void
}

interface OrbitWindow {
  win: BrowserWindow
  ready: boolean
  timeout?: ReturnType<typeof setTimeout>
}

interface OpenOrbit {
  frame: AvatarOrbitFrame
  origin: Electron.Point
  eligible: () => boolean
  shown: boolean
  notice?: { inside: boolean; hovered: AvatarOrbitView['hovered'] }
  timeout?: ReturnType<typeof setTimeout>
  pointerTimer?: ReturnType<typeof setInterval>
}

function validGeometry(value: unknown): value is AvatarOrbitGeometry {
  if (!isRecord(value) || !isRecord(value.anchor) || !isRecord(value.viewport)) {
    return false
  }

  const { anchor, viewport, iconSize } = value

  return (
    (iconSize === 40 || iconSize === 48) &&
    Number.isSafeInteger(viewport.width) &&
    Number.isSafeInteger(viewport.height) &&
    isFiniteNumber(viewport.width) &&
    isFiniteNumber(viewport.height) &&
    viewport.width >= DESKTOP_LAYOUT.minRailDisplayWidth &&
    viewport.height > DESKTOP_LAYOUT.bottomInset &&
    isFiniteNumber(anchor.x) &&
    isFiniteNumber(anchor.y) &&
    anchor.width === DESKTOP_LAYOUT.avatarSize &&
    anchor.height === DESKTOP_LAYOUT.avatarSize &&
    Math.abs(anchor.x + anchor.width / 2 - viewport.width / 2) <= 2 &&
    anchor.y >= 0 &&
    anchor.y + anchor.height <= viewport.height
  )
}

function orbitLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200
}

function validView(value: unknown): value is AvatarOrbitView {
  if (!isRecord(value) || !isRecord(value.entries)) {
    return false
  }

  const { entries, focused, hovered, menu } = value

  return (
    orbitLabel(value.listLabel) &&
    orbitLabel(value.closeLabel) &&
    SPIRITAGENT_UI_THEMES.some(theme => theme === value.theme) &&
    (focused === null || focused === 'close-window' || isAvatarOrbitApp(focused)) &&
    (hovered === null || isAvatarOrbitApp(hovered)) &&
    (menu === null || isAvatarOrbitApp(menu)) &&
    AVATAR_ORBIT_APPS.every(app => {
      const entry = entries[app]

      return (
        isRecord(entry) &&
        orbitLabel(entry.title) &&
        orbitLabel(entry.label) &&
        ['current', 'running', 'minimized', 'unread'].every(flag => typeof entry[flag] === 'boolean')
      )
    })
  )
}

function validRequest(value: unknown): value is AvatarOrbitRequest {
  return (
    isRecord(value) &&
    isFiniteNumber(value.id) &&
    Number.isSafeInteger(value.id) &&
    value.id > 0 &&
    Number.isSafeInteger(value.epoch) &&
    (value.content === null ||
      (isRecord(value.content) && validGeometry(value.content.geometry) && validView(value.content.view)))
  )
}

function validAction(value: unknown): value is AvatarOrbitAction {
  return (
    isRecord(value) &&
    isAvatarOrbitApp(value.app) &&
    (value.kind === 'activate' || value.kind === 'context-menu' || value.kind === 'close-window')
  )
}

function popupBounds({ origin, frame }: OpenOrbit): Electron.Rectangle {
  const { bounds } = frame.layout

  return { ...bounds, x: origin.x + bounds.x, y: origin.y + bounds.y }
}

function sameBounds(actual: Electron.Rectangle, target: Electron.Rectangle): boolean {
  return (
    Math.abs(actual.x - target.x) <= 2 &&
    Math.abs(actual.y - target.y) <= 2 &&
    Math.abs(actual.width - target.width) <= 2 &&
    Math.abs(actual.height - target.height) <= 2
  )
}

export function createDesktopAvatarOrbit(options: OrbitOptions) {
  let owner: BrowserWindow | null = null
  let popup: OrbitWindow | null = null
  let open: OpenOrbit | null = null
  let latestId = 0
  let ignoreMouse = true

  function notice(payload: AvatarOrbitNotice): void {
    sendToWindow(owner, IPC.event.avatarOrbitNotice, payload)
  }

  function setIgnore(win: BrowserWindow, ignore: boolean): void {
    if (ignore !== ignoreMouse) {
      win.setIgnoreMouseEvents(ignore)
      ignoreMouse = ignore
    }
  }

  function dismiss(notifyOwner = false): void {
    const previous = open

    if (!previous) {
      return
    }

    open = null
    clearTimeout(previous.timeout)
    clearInterval(previous.pointerTimer)

    if (popup && !popup.win.isDestroyed()) {
      popup.win.hide()
      setIgnore(popup.win, true)

      if (popup.ready) {
        sendToWindow(popup.win, IPC.event.avatarOrbitFrame, null)
      }
    }

    if (notifyOwner) {
      notice({ id: previous.frame.id, kind: 'dismissed' })
    }
  }

  function destroyPopup(): void {
    const previous = popup
    popup = null
    ignoreMouse = true
    clearTimeout(previous?.timeout)

    if (previous && !previous.win.isDestroyed()) {
      previous.win.destroy()
    }
  }

  function handlePopupFailure(reason: unknown): void {
    options.log(`[desktop] avatar orbit: ${errorMessage(reason)}`)
    destroyPopup()

    if (open) {
      clearTimeout(open.timeout)
      open.shown = false
      notice({ id: open.frame.id, kind: 'failed' })
    }
  }

  function publish(): void {
    if (popup?.ready && open) {
      sendToWindow(popup.win, IPC.event.avatarOrbitFrame, open.frame)
    }
  }

  function makePopup(): OrbitWindow {
    const win = new BrowserWindow({
      width: 1,
      height: 1,
      show: false,
      frame: false,
      thickFrame: false,
      transparent: true,
      backgroundColor: '#00000000',
      // Windows：不可激活窗口在 WM_MOUSEACTIVATE 回 MA_NOACTIVATEANDEAT，鼠标按键被系统丢弃；
      // macOS：面板保持不可激活，由 acceptFirstMouse 承接首次点击。
      focusable: process.platform !== 'darwin',
      skipTaskbar: true,
      resizable: false,
      fullscreenable: false,
      hasShadow: false,
      ...(process.platform === 'darwin'
        ? { type: 'panel', acceptFirstMouse: true, hiddenInMissionControl: true, enableLargerThanScreen: true }
        : {}),
      webPreferences: {
        preload: options.preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        zoomFactor: 1,
        devTools: false
      }
    })

    const pane: OrbitWindow = { win, ready: false }
    popup = pane

    const onFailure = (reason: unknown): void => {
      if (popup === pane) {
        handlePopupFailure(reason)
      }
    }

    ignoreMouse = true
    win.setIgnoreMouseEvents(true)
    win.setAlwaysOnTop(true, 'pop-up-menu')
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', event => event.preventDefault())
    win.webContents.on('will-redirect', event => event.preventDefault())
    win.webContents.on('before-mouse-event', (_event, input) => {
      if (open?.shown && open.eligible() && (input.type === 'mouseDown' || input.type === 'mouseWheel')) {
        options.onInteraction()
      }
    })
    win.webContents.once('render-process-gone', (_event, details) => onFailure(details.reason))
    win.once('unresponsive', () => onFailure('renderer unresponsive'))
    win.once('closed', () => onFailure('window closed'))
    pane.timeout = setTimeout(() => onFailure('renderer readiness timed out'), LOAD_TIMEOUT)
    void win.loadURL(options.url()).catch(onFailure)

    return pane
  }

  function prewarm(win: BrowserWindow): void {
    owner = win
    latestId = 0
    win.on('blur', () => {
      // 点击浮层会让桌面失焦；指针在入口/菜单内或浮层自身已激活时保留，交给指针离开或 Esc 收起。
      if (open?.notice?.inside || popup?.win.isFocused()) {
        return
      }

      interrupt()
    })
    win.on('hide', interrupt)
    win.once('closed', () => {
      if (owner === win) {
        destroy()
      }
    })
    win.webContents.on('did-start-navigation', details => {
      if (owner === win && details.isMainFrame && !details.isSameDocument) {
        dismiss()
        latestId = 0
      }
    })

    try {
      makePopup()
    } catch (error) {
      handlePopupFailure(error)
    }
  }

  function interrupt(): void {
    dismiss(true)
  }

  function destroy(): void {
    owner = null
    dismiss()
    destroyPopup()
  }

  function samplePointer(session: OpenOrbit): void {
    let cursor: Electron.Point

    try {
      cursor = screen.getCursorScreenPoint()
    } catch (error) {
      options.log(`[desktop] avatar orbit pointer: ${errorMessage(error)}`)
      interrupt()

      return
    }

    const { layout, view, id } = session.frame
    const point = { x: cursor.x - session.origin.x, y: cursor.y - session.origin.y }
    const hovered = layout.slots.find(slot => avatarOrbitContains(slot.button, point))?.app ?? null
    const menu = layout.slots.find(slot => slot.app === view.menu)?.menu
    const menuHit = menu !== undefined && avatarOrbitContains(menu, point)

    const inside =
      avatarOrbitContains(layout.anchor, point) ||
      avatarOrbitContains(layout.fan, point) ||
      (menu !== undefined && avatarOrbitContains(avatarOrbitMenuCorridor(menu), point))

    // 连接头像与图标的间隙维持悬停，原生窗口只在按钮上捕获点击。
    if (session.shown && popup) {
      try {
        setIgnore(popup.win, hovered === null && !menuHit)
      } catch (error) {
        handlePopupFailure(error)
      }
    }

    if (session.notice?.inside !== inside || session.notice.hovered !== hovered) {
      session.notice = { inside, hovered }
      notice({ id, kind: 'pointer', inside, hovered })
    }
  }

  function setOrbit(sender: WebContents, request: AvatarOrbitRequest): void {
    const { epoch, id, content } = request

    if (id < latestId) {
      return
    }

    const eligible = options.captureEligibility(sender, epoch)

    if (!eligible() || !owner || !owner.isVisible()) {
      if (!open?.eligible()) {
        latestId = id
        dismiss()
      }

      notice({ id, kind: 'dismissed' })

      return
    }

    if (!content) {
      latestId = id
      dismiss()

      return
    }

    if (id === latestId) {
      if (open) {
        open.frame = { ...open.frame, view: content.view }
        publish()
      }

      return
    }

    latestId = id
    dismiss()

    const display = options.displayBounds()
    const origin = owner.getContentBounds()
    const { viewport } = content.geometry

    if (
      !display ||
      Math.abs(display.x - origin.x) > 2 ||
      Math.abs(display.y - origin.y) > 2 ||
      Math.abs(display.width - viewport.width) > 2 ||
      Math.abs(display.height - viewport.height) > 2 ||
      Math.abs(origin.width - viewport.width) > 2 ||
      Math.abs(origin.height - viewport.height) > 2
    ) {
      notice({ id, kind: 'dismissed' })

      return
    }

    const layout = getAvatarOrbitLayout(content.geometry)
    const session: OpenOrbit = { frame: { id, layout, view: content.view }, origin, eligible, shown: false }
    open = session
    session.pointerTimer = setInterval(() => samplePointer(session), POINTER_INTERVAL)

    try {
      const pane = popup ?? makePopup()
      pane.win.setBounds(popupBounds(session))
      session.timeout = setTimeout(() => handlePopupFailure('first frame timed out'), SHOW_TIMEOUT)
      publish()
    } catch (error) {
      handlePopupFailure(error)
    }

    samplePointer(session)
  }

  function register(ipcMain: IpcMain): () => void {
    function assertSender(event: IpcMainInvokeEvent, win: BrowserWindow | null): void {
      if (!isSenderWindow(event.sender, win) || event.senderFrame !== event.sender.mainFrame) {
        throw new Error('无效头像菜单窗口。')
      }
    }

    ipcMain.handle(IPC.invoke.avatarOrbitSet, (event, raw: unknown) => {
      assertSender(event, owner)

      if (!validRequest(raw)) {
        throw new Error('无效头像菜单布局。')
      }

      setOrbit(event.sender, raw)
    })

    ipcMain.handle(IPC.invoke.avatarOrbitReady, event => {
      const pane = popup
      assertSender(event, pane?.win ?? null)

      if (pane && !pane.ready) {
        clearTimeout(pane.timeout)
        pane.ready = true
        publish()
      }
    })

    ipcMain.handle(IPC.invoke.avatarOrbitPainted, (event, id: unknown) => {
      const pane = popup
      const session = open
      assertSender(event, pane?.win ?? null)

      if (!pane || !session || session.frame.id !== id || session.shown) {
        return
      }

      if (!session.eligible() || !owner?.isVisible()) {
        interrupt()

        return
      }

      try {
        clearTimeout(session.timeout)
        pane.win.showInactive()
        const bounds = popupBounds(session)

        // macOS 可能在首次显示时重新避让 Dock，浮层和桌面仍须使用同一坐标。
        if (!sameBounds(pane.win.getContentBounds(), bounds)) {
          pane.win.setBounds(bounds)

          if (!sameBounds(pane.win.getContentBounds(), bounds)) {
            throw new Error('window geometry did not settle')
          }
        }

        session.shown = true
      } catch (error) {
        handlePopupFailure(error)

        return
      }

      samplePointer(session)
    })

    ipcMain.handle(IPC.invoke.avatarOrbitAction, (event, id: unknown, action: unknown) => {
      assertSender(event, popup?.win ?? null)
      const session = open
      const target = owner

      if (!target || !session?.shown || id !== session.frame.id || !session.eligible() || !validAction(action)) {
        return
      }

      const { view } = session.frame

      if (action.kind !== 'activate' && !view.entries[action.app].running) {
        return
      }

      if (action.kind === 'close-window' && view.menu !== action.app) {
        return
      }

      notice({ id: session.frame.id, kind: 'action', action })

      if (action.kind === 'activate') {
        dismiss()
        options.activate(target, session.eligible)

        return
      }

      // 浮层按下时会短暂成为激活窗口；动作后把焦点交还桌面窗口，Esc 与键盘路径继续有效。
      options.activate(target, () => open === session && session.eligible())
    })

    return () => {
      ipcMain.removeHandler(IPC.invoke.avatarOrbitSet)
      ipcMain.removeHandler(IPC.invoke.avatarOrbitReady)
      ipcMain.removeHandler(IPC.invoke.avatarOrbitPainted)
      ipcMain.removeHandler(IPC.invoke.avatarOrbitAction)
    }
  }

  return { destroy, interrupt, prewarm, register }
}
