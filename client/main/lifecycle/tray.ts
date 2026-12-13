import {
  type App,
  type BrowserWindow,
  type dialog,
  type Menu,
  type MenuItemConstructorOptions,
  type nativeImage,
  screen,
  type Tray
} from 'electron'

import { errorMessage } from '@runtime'

import { labelAccounts } from '../../shared/accounts'
import type { BackendSessionPort } from '../shared/backend-port'
import { showAccountRemovalError } from '../shared/lib/account-removal'
import { getCurrentLanguage, setClientLanguage } from '../shared/lib/client-language'
import { hideAndSkipTaskbar, isWindowShown, sendToWindow } from '../shared/utils'

import type { DesktopPresentation } from './desktop-presentation'
import type { SurfacesManager } from './surfaces'

interface TrayDeps {
  Menu: typeof Menu
  Tray: typeof Tray
  app: App
  dialog: typeof dialog
  ensureBackendSession: () => BackendSessionPort
  getIsQuitting: () => boolean
  getMainWindow: () => BrowserWindow | null | undefined
  createWindow: () => void
  getAppIconPath: () => null | string
  nativeImage: typeof nativeImage
  rememberLog: (chunk: string) => void
  removeAccount: (accountId: string, isLive?: () => boolean) => Promise<void>
  surfaces: SurfacesManager
  presentation: Pick<DesktopPresentation, 'getState' | 'setMode' | 'captureUiState'>
  switchAccount: (accountId: string) => Promise<unknown>
}

const TRAY_STRINGS = {
  zh: {
    brandName: '唤生',
    activate: '激活...',
    accountSwitch: '切换账户',
    addAccount: '添加账户…',
    removeAccount: '移除账户',
    switchFailed: '切换账户失败',
    hide: '隐藏',
    language: '语言 / Language',
    openMain: '打开主窗口',
    quit: (brandName: string) => `退出 ${brandName}`,
    resetPosition: '一键归位',
    show: '显示',
    presentation: '呈现方式',
    desktopMode: '桌面模式',
    windowMode: '窗口模式',
    presentationFailed: '呈现方式切换失败'
  },
  en: {
    brandName: 'SpiritAgent',
    activate: 'Activate...',
    accountSwitch: 'Switch Account',
    addAccount: 'Add Account…',
    removeAccount: 'Remove Account',
    switchFailed: 'Could not switch account',
    hide: 'Hide',
    language: 'Language / 语言',
    openMain: 'Open Main Window',
    quit: (brandName: string) => `Quit ${brandName}`,
    resetPosition: 'Reset Position',
    show: 'Show',
    presentation: 'Presentation',
    desktopMode: 'Desktop mode',
    windowMode: 'Window mode',
    presentationFailed: 'Could not change presentation'
  }
} as const

const MAC_TRAY_ICON_SIZE = 16

let trayInstance: null | Tray = null
let trayDeps: null | TrayDeps = null
let busy = false
let lastMenu = ''

function isAuthenticated(): boolean {
  return Boolean(trayDeps?.ensureBackendSession().getSession())
}

function isSpriteVisible(): boolean {
  return isWindowShown(trayDeps?.getMainWindow())
}

export async function showActivation(): Promise<void> {
  const deps = trayDeps

  if (!deps || deps.getIsQuitting()) {
    throw new Error('当前窗口不可用。')
  }

  const current = () => deps.ensureBackendSession().getSession()?.sessionId
  const identity = current()
  const isLive = () => identity === current() && !deps.getIsQuitting()

  const assertLive = () => {
    if (!isLive()) {
      throw new Error('账户已变化，请重新打开。')
    }
  }

  if (identity) {
    if (deps.presentation.getState().effectiveMode === 'desktop') {
      await deps.presentation.setMode('window')
    } else {
      await deps.presentation.captureUiState()
    }
  }

  assertLive()
  await deps.surfaces.closeSurface()
  assertLive()
  showSpriteWindow()
  const win = deps.getMainWindow()

  if (!win || win.isDestroyed()) {
    throw new Error('当前窗口不可用。')
  }

  const activate = () => {
    if (isLive() && win === deps.getMainWindow()) {
      sendToWindow(win, 'spiritagent:tray:activate')
    }
  }

  if (win.webContents.isLoading()) {
    win.webContents.once('did-finish-load', activate)
  } else {
    activate()
  }
}

function resizeMacTrayIcon(
  image: ReturnType<typeof nativeImage.createFromPath>,
  nativeImageApi: typeof nativeImage
): ReturnType<typeof nativeImage.createFromPath> {
  const trayImage = nativeImageApi.createEmpty()

  for (const scaleFactor of [1, 2]) {
    const pixelSize = MAC_TRAY_ICON_SIZE * scaleFactor
    const representation = image.resize({ height: pixelSize, width: pixelSize })

    trayImage.addRepresentation({
      buffer: representation.toPNG(),
      height: pixelSize,
      scaleFactor,
      width: pixelSize
    })
  }

  return trayImage
}

async function runTrayAction(
  failure: 'switchFailed' | 'addAccount' | 'removeAccount' | 'presentationFailed' | 'language',
  run: (deps: TrayDeps) => Promise<unknown>
): Promise<void> {
  const deps = trayDeps

  if (!deps || busy || deps.getIsQuitting()) {
    return
  }

  busy = true
  rebuildTrayMenu()

  try {
    await run(deps)
  } catch (error) {
    if (failure === 'removeAccount') {
      showAccountRemovalError(deps.dialog, error)
    } else {
      deps.dialog.showErrorBox(TRAY_STRINGS[getCurrentLanguage()][failure], errorMessage(error))
    }
  } finally {
    busy = false
    rebuildTrayMenu()
  }
}

function setSystemLanguage(lang: 'en' | 'zh'): void {
  if (lang !== getCurrentLanguage()) {
    void runTrayAction('language', async () => {
      const result = await setClientLanguage(lang)

      if (!result.ok) {
        throw new Error(result.error ?? '语言设置未保存。')
      }
    })
  }
}

export function rebuildTrayMenu(): void {
  if (!trayDeps || !trayInstance || trayInstance.isDestroyed()) {
    return
  }

  const authed = isAuthenticated()
  const visible = isSpriteVisible()
  const currentLang = getCurrentLanguage()
  const t = TRAY_STRINGS[currentLang]
  const presentation = trayDeps.presentation.getState()
  const saved = trayDeps.ensureBackendSession().listAccounts()

  const signature = JSON.stringify([
    currentLang,
    authed,
    visible,
    busy,
    saved,
    presentation.supported,
    presentation.effectiveMode,
    presentation.status,
    presentation.switchBlockedReason
  ])

  if (lastMenu === signature) {
    return
  }

  const add = () => void runTrayAction('addAccount', showActivation)

  const mainAction = visible
    ? { click: hideMainWindow, label: t.hide }
    : authed
      ? { click: showMainWindow, label: t.show }
      : { click: add, enabled: !busy, label: t.activate }

  const template: MenuItemConstructorOptions[] = [
    mainAction,
    {
      enabled: !busy && presentation.effectiveMode !== 'desktop',
      click: resetMainWindowPosition,
      label: t.resetPosition
    }
  ]

  if (authed) {
    template.push(
      { type: 'separator' },
      {
        click: () => void openSurfaceFromTray(),
        label: t.openMain
      }
    )
  }

  if (authed && presentation.supported) {
    const enabled =
      !busy &&
      !presentation.switchBlockedReason &&
      presentation.status !== 'starting' &&
      presentation.status !== 'recovering'

    template.push({
      label: t.presentation,
      submenu: [
        ...(presentation.switchBlockedReason
          ? [{ label: presentation.switchBlockedReason, enabled: false }, { type: 'separator' as const }]
          : []),
        ...(['window', 'desktop'] as const).map(mode => ({
          type: 'radio' as const,
          label: mode === 'window' ? t.windowMode : t.desktopMode,
          checked: presentation.effectiveMode === mode,
          enabled,
          click: () => void runTrayAction('presentationFailed', deps => deps.presentation.setMode(mode))
        }))
      ]
    })
  }

  template.push(
    { type: 'separator' },
    {
      label: t.language,
      enabled: !busy,
      submenu: (['zh', 'en'] as const).map(lang => ({
        checked: currentLang === lang,
        click: () => setSystemLanguage(lang),
        label: lang === 'zh' ? '简体中文' : 'English',
        type: 'radio' as const
      }))
    }
  )

  const accounts = labelAccounts(saved)

  const accountItems: MenuItemConstructorOptions[] = accounts.map(account => ({
    checked: account.active,
    click: () => void runTrayAction('switchFailed', deps => deps.switchAccount(account.id)),
    enabled: !busy,
    label: account.label,
    type: 'radio'
  }))

  if (accountItems.length) {
    accountItems.push({ type: 'separator' })
  }

  accountItems.push({ click: add, enabled: !busy, label: t.addAccount })

  if (accounts.length) {
    accountItems.push({
      enabled: !busy,
      label: t.removeAccount,
      submenu: accounts.map(account => ({
        click: () => void runTrayAction('removeAccount', deps => deps.removeAccount(account.id)),
        label: account.label
      }))
    })
  }

  template.push(
    { type: 'separator' },
    { label: t.accountSwitch, submenu: accountItems },
    { type: 'separator' },
    { click: quitAppFully, label: t.quit(t.brandName) }
  )

  const menu = trayDeps.Menu.buildFromTemplate(template)
  trayInstance.setToolTip(t.brandName)
  trayInstance.setContextMenu(menu)
  lastMenu = signature
}

export function installCloseInterceptor(win: BrowserWindow): void {
  win.on('close', event => {
    if (trayDeps?.getIsQuitting()) {
      return
    }

    event.preventDefault()
    hideAndSkipTaskbar(win)

    rebuildTrayMenu()
  })

  // 每次创建精灵窗都经此挂载；首个窗口创建时托盘依赖尚未注入，因此在事件发生时再取 surfaces。
  const onVisibilityChanged = (): void => {
    rebuildTrayMenu()
    trayDeps?.surfaces.publishSpriteVisibility()
  }

  win.on('show', onVisibilityChanged)
  win.on('hide', onVisibilityChanged)
  win.on('minimize', onVisibilityChanged)
  win.on('restore', onVisibilityChanged)
}

function hideMainWindow(): void {
  const win = trayDeps?.getMainWindow()

  if (win && !win.isDestroyed()) {
    hideAndSkipTaskbar(win)

    rebuildTrayMenu()
  }
}

export function showMainWindow(): void {
  if (trayDeps?.surfaces.isOpen() || trayDeps?.presentation.getState().effectiveMode === 'desktop') {
    void openSurfaceFromTray()

    return
  }

  showSpriteWindow()
}

function showSpriteWindow(): void {
  const win = trayDeps?.getMainWindow()

  if (!win || win.isDestroyed()) {
    trayDeps?.createWindow()
    rebuildTrayMenu()

    return
  }

  if (win.isMinimized()) {
    win.restore()
  }

  if (!win.isVisible()) {
    // Windows 再次显示浮层前须恢复任务栏隐藏。
    if (process.platform === 'win32') {
      win.setSkipTaskbar(true)
    }

    win.show()
  }

  win.focus()
  rebuildTrayMenu()
}

function resetMainWindowPosition(): void {
  if (!trayDeps || busy || trayDeps.presentation.getState().effectiveMode === 'desktop') {
    return
  }

  const win = trayDeps.getMainWindow()

  if (!win || win.isDestroyed()) {
    trayDeps?.createWindow()
    rebuildTrayMenu()

    return
  }

  if (win.isMinimized()) {
    win.restore()
  }

  try {
    win.setBounds(screen.getPrimaryDisplay().workArea)
    win.setAlwaysOnTop(true, 'floating')
    showSpriteWindow()
    win.moveTop()
    sendToWindow(win, 'spiritagent:tray:reset-position')
  } catch (error) {
    trayDeps.dialog.showErrorBox(TRAY_STRINGS[getCurrentLanguage()].resetPosition, errorMessage(error))
  }

  rebuildTrayMenu()
}

export function toggleMainWindow(): void {
  if (trayDeps?.surfaces.isOpen() || trayDeps?.presentation.getState().effectiveMode === 'desktop') {
    void openSurfaceFromTray()

    return
  }

  if (isSpriteVisible()) {
    hideMainWindow()
  } else {
    showMainWindow()
  }
}

export async function openSurfaceFromTray(toggle = false): Promise<void> {
  if (!trayDeps || trayDeps.getIsQuitting()) {
    return
  }

  if (!isAuthenticated()) {
    await runTrayAction('addAccount', showActivation)

    return
  }

  try {
    await (toggle ? trayDeps.surfaces.toggleSurface() : trayDeps.surfaces.openSurface())
  } catch (error) {
    if (!trayDeps.getIsQuitting()) {
      trayDeps.dialog.showErrorBox(TRAY_STRINGS[getCurrentLanguage()].openMain, errorMessage(error))
    }
  }
}

function quitAppFully(): void {
  trayDeps?.app.quit()
}

export function installTray(deps: TrayDeps): null | Tray {
  trayDeps = deps
  lastMenu = ''

  let image: null | ReturnType<typeof deps.nativeImage.createFromPath> = null

  try {
    const iconPath = trayDeps.getAppIconPath()
    image = iconPath ? deps.nativeImage.createFromPath(iconPath) : null

    if (!image || image.isEmpty()) {
      deps.rememberLog('[tray] no usable icon resolved — operating in hide-only mode')

      return null
    }

    if (process.platform === 'darwin') {
      image = resizeMacTrayIcon(image, deps.nativeImage)
    }
  } catch (err) {
    const message = errorMessage(err)
    deps.rememberLog(`[tray] icon load failed: ${message} — operating in hide-only mode`)

    return null
  }

  try {
    trayInstance = new deps.Tray(image)
  } catch (err) {
    const message = errorMessage(err)
    deps.rememberLog(`[tray] init failed: ${message} — operating in hide-only mode`)

    return null
  }

  rebuildTrayMenu()

  trayInstance.on('click', toggleMainWindow)

  trayInstance.on('double-click', () => {
    void openSurfaceFromTray()
  })

  return trayInstance
}

export function destroyTray(): void {
  if (trayInstance && !trayInstance.isDestroyed()) {
    trayInstance.destroy()
  }

  trayInstance = null
}

export function registerSingleInstanceForwarder(deps: TrayDeps): void {
  deps.app.on('second-instance', () => {
    deps.rememberLog('[instance] second-instance forwarded')
    showMainWindow()
  })
}
