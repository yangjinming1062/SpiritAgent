import fs from 'node:fs'
import path from 'node:path'

import {
  app,
  type BrowserWindow,
  clipboard,
  dialog,
  net as electronNet,
  ipcMain,
  Menu,
  nativeImage,
  powerMonitor,
  safeStorage,
  session,
  Tray
} from 'electron'

import type { SpiritAgentUiTheme } from '@ipc/contracts'
import { errorMessage } from '@runtime'

import { createBackendClient, isRetryableBackendError } from '../backend/client'
import { createDesktopGateway } from '../backend/gateway'
import { createBackendHttp, createElectronFetch } from '../backend/http'
import { createBackendSession } from '../backend/session'
import { createSessionRuntime } from '../backend/session-runtime'
import { createAssetDiskCache } from '../ipc/asset-disk-cache'
import { createAuthBroadcaster, type registerAuthIpc } from '../ipc/auth'
import { createBackendAssetReader } from '../ipc/connection'
import { registerMediaIpc } from '../ipc/media'
import { createRunnerHost } from '../ipc/runner'
import { createSessionHistoryDiskCache } from '../ipc/session-history-disk-cache'
import { cleanupShortcuts, syncShortcutsFromConfig } from '../ipc/shortcuts'
import { createVoicePlaybackStore } from '../ipc/voice-playback-store'
import { installAppQuit } from '../lifecycle/app-quit'
import { createAudioOutput } from '../lifecycle/audio-output'
import { createDesktopLogger } from '../lifecycle/desktop-log'
import { createDesktopPresentation, type DesktopPresentation } from '../lifecycle/desktop-presentation'
import { applyAppIdentity, createMenu } from '../lifecycle/menu'
import { createOpenExternalUrl } from '../lifecycle/open-external-url'
import { applyChromiumSwitches } from '../lifecycle/platform'
import { createAppIconResolver, createRendererUrl } from '../lifecycle/renderer-paths'
import { acquireSingleInstance } from '../lifecycle/single-instance'
import { createSpriteWindowFactory } from '../lifecycle/sprite-window'
import { createSurfaceCompanionPreferences } from '../lifecycle/surface-companion'
import { createSurfaceWindowFactory } from '../lifecycle/surface-window'
import { createSurfacesManager, type SurfacesManager } from '../lifecycle/surfaces'
import {
  destroyTray,
  installCloseInterceptor,
  installTray,
  rebuildTrayMenu,
  registerSingleInstanceForwarder,
  showMainWindow
} from '../lifecycle/tray'
import { createWindowHandlers } from '../lifecycle/window-handlers'
import { createZoomPersistence } from '../lifecycle/zoom-persistence'
import { createRunnerBridge } from '../runner/bridge'
import { createRunnerProcess, RUNNER_PROCESS_STOP_TIMEOUT_MS } from '../runner/process'
import { createRunnerWsServer } from '../runner/rpc-ws'
import { installedRunnerPython } from '../runner/venv'
import { ASSET_FETCH_TIMEOUT_MS, DEFAULT_CSP_POLICY, DEV_CSP_POLICY } from '../security/hardening'
import { isSenderWindow } from '../security/ipc-trust'
import { resolveDesktopHome, resolveInstallHome } from '../security/paths'
import type { BackendSessionPort } from '../shared/backend-port'
import { readStoredBackendUrl } from '../shared/config'
import { createConfigSync, uiThemeFromConfig } from '../shared/lib/config-sync'
import * as runnerConfigStore from '../shared/lib/runner-config-store'
import { broadcastExcept, broadcastToRenderers, fileExists } from '../shared/utils'

export type EntryServices = ReturnType<typeof createEntryServices>

export function createEntryServices() {
  const isPackaged = app.isPackaged
  const devServer = isPackaged ? undefined : process.env.SPIRITAGENT_DESKTOP_DEV_SERVER
  const isMac = process.platform === 'darwin'
  const appRoot = app.getAppPath()

  const singleInstance = acquireSingleInstance(app)

  let mainWindow: BrowserWindow | null = null
  const getMainWindow = (): BrowserWindow | null => mainWindow

  const publishUiTheme = (theme: SpiritAgentUiTheme): void => {
    presentation.setUiTheme(theme)
    broadcastToRenderers('spiritagent:ui-theme-changed', { theme })
  }

  const remoteDisplayReason = applyChromiumSwitches(app)

  const spiritagentHome = resolveDesktopHome()
  fs.mkdirSync(spiritagentHome, { recursive: true })
  app.setPath('userData', spiritagentHome)

  const desktopLogger = createDesktopLogger({ isPackaged, spiritagentHome })

  const { rememberLog } = desktopLogger

  const audioOutput = createAudioOutput(rememberLog)

  runnerConfigStore.init({ spiritagentHome })

  const appName = '唤生'
  const electronFetch = createElectronFetch(electronNet)
  const backendHttp = createBackendHttp(electronFetch)

  const ensureBackendSession = (): BackendSessionPort => sessionRuntime.ensureBackendSession()

  const configSync = createConfigSync({
    createBackendClient: ({ baseUrl, token }) => createBackendClient({ baseUrl, token, fetch: electronFetch }),
    getCurrentAuth: () => sessionRuntime.getCurrentAuth(),
    isRetryableError: isRetryableBackendError,
    log: rememberLog,
    onSyncError: accountId => broadcastToRenderers('spiritagent:prefs-sync-failed', accountId),
    onHydrated: payload => {
      const theme = uiThemeFromConfig(runnerConfigStore.read())

      syncShortcutsFromConfig()

      broadcastToRenderers('spiritagent:prefs-hydrated', payload)

      if (theme) {
        publishUiTheme(theme)
      }

      rebuildTrayMenu()
    }
  })

  runnerConfigStore.setCloudSync(configSync)

  const seedUiTheme = (): string | undefined => uiThemeFromConfig(runnerConfigStore.read())

  const rendererUrlFor = createRendererUrl(appRoot, devServer)
  const getAppIconPath = createAppIconResolver(appRoot)

  applyAppIdentity(app, appName)

  const zoomPersistence = createZoomPersistence({ app, rememberLog })
  const surfaceCompanionPreferences = createSurfaceCompanionPreferences(app, rememberLog)
  const openExternalUrl = createOpenExternalUrl(rememberLog)

  const menu = createMenu({
    app,
    appName,
    getMainWindow,
    isMac,
    menu: Menu,
    minimizeWindow: win => surfaces.minimizeWindow(win),
    toggleMaximizeWindow: win => surfaces.toggleMaximizeWindow(win),
    zoomPersistence
  })

  const windowHandlers = createWindowHandlers({
    clipboard,
    dialog,
    cspPolicies: { dev: DEV_CSP_POLICY, prod: DEFAULT_CSP_POLICY },
    rendererUrlFor,
    isMac,
    isPackaged,
    menu: Menu,
    openExternalUrl,
    rememberLog,
    session,
    zoomPersistence
  })

  const preloadPath = path.join(import.meta.dirname, 'preload.cjs')

  const { createSpriteWindow, syncSpriteToDisplay } = createSpriteWindowFactory({
    app,
    getAppIconPath,
    getMainWindow,
    installCloseInterceptor,
    isMac,
    preloadPath,
    rememberLog,
    rendererUrlFor,
    seedTheme: seedUiTheme,
    setMainWindow: win => {
      mainWindow = win
    },
    spriteTransparent: !remoteDisplayReason,
    windowHandlers,
    zoomPersistence
  })

  const { createSurfaceWindow, navigateSurfaceWindow } = createSurfaceWindowFactory({
    app,
    appName,
    getAppIconPath,
    getSurfaces: () => surfaces,
    isMac,
    isQuitting: () => appQuit.isQuitting(),
    preloadPath,
    rebuildTrayMenu,
    rememberLog,
    rendererUrlFor,
    seedTheme: seedUiTheme,
    windowHandlers,
    zoomPersistence
  })

  let authActions: ReturnType<typeof registerAuthIpc> | undefined

  const authBroadcaster = createAuthBroadcaster({
    syncRunner: () => runnerHost.syncSession(),
    onAuthChanged: () => {
      mediaIpc.authChanged()
      gatewayRuntime.authChanged()
    },
    configSync,
    ensureBackendSession,
    log: rememberLog,
    rebuildTrayMenu
  })

  const surfaces: SurfacesManager = createSurfacesManager({
    onScreenLockChanged: locked => presentation.setScreenLocked(locked),
    authIdentity: () => ensureBackendSession().getSession()?.sessionId ?? null,
    createWindow: createSurfaceWindow,
    getCompanionPreference: () => surfaceCompanionPreferences.get(),
    getSpriteWindow: getMainWindow,
    isQuitting: () => appQuit.isQuitting(),
    navigateWindow: navigateSurfaceWindow,
    prepareWindow: (win, target) => presentation.restoreUiState(win, target),
    isPreferencesSender: sender => presentation.isDesktopSender(sender),
    rememberLog,
    saveCompanionPreference: preference => surfaceCompanionPreferences.set(preference),
    syncSpriteToDisplay,
    routeToDesktop: payload => presentation.navigate(payload)
  })

  surfaces.registerIpcHandlers({ ipcMain })

  const presentation: DesktopPresentation = createDesktopPresentation({
    userData: spiritagentHome,
    preloadPath,
    backgroundPreloadPath: path.join(import.meta.dirname, 'preload-background.cjs'),
    avatarOrbitPreloadPath: path.join(import.meta.dirname, 'preload-avatar-orbit.cjs'),
    helperPath: isPackaged
      ? path.join(process.resourcesPath, 'desktop-host.exe')
      : path.join(appRoot, 'build', process.arch, 'desktop-host.exe'),
    developmentPreparationError: isPackaged ? undefined : process.env.SPIRITAGENT_DESKTOP_DEV_PREPARATION_ERROR,
    rendererUrlFor,
    seedTheme: seedUiTheme,
    getSpriteWindow: getMainWindow,
    getMainWindow: surfaces.getWindow,
    restoreMain: surfaces.restoreMainWindow,
    isSettingsSender: sender => Boolean(isSenderWindow(sender, getMainWindow()) || surfaces.isSurfaceSender(sender)),
    closeSurfaces: surfaces.closeSurface,
    restoreSprite: () => {
      if (!appQuit.isQuitting()) {
        zoomPersistence.restorePersistedZoomLevel(getMainWindow())
        showMainWindow()
      }
    },
    authenticated: () => Boolean(ensureBackendSession().getSession()),
    authIdentity: () => ensureBackendSession().getSession()?.sessionId ?? null,
    authAccountId: () => ensureBackendSession().getSession()?.accountId ?? null,
    loadMedia: async (sender, reference) => {
      const asset = await readBackendAsset(sender, { ...reference, preferCache: true })

      return { bytes: asset.buffer, mime: asset.mime }
    },
    lockZoom: zoomPersistence.lockZoom,
    installWindowHandlers: windowHandlers.installSurfaceWindowHandlers,
    log: rememberLog,
    onModeChanged: rebuildTrayMenu
  })

  presentation.registerIpc(ipcMain)

  const sessionRuntime = createSessionRuntime({
    createSession: createBackendSession,
    fetchImpl: electronFetch,
    log: rememberLog,
    onExpired: previous => {
      void authActions?.publishExpiredSession(previous).catch(error => {
        rememberLog(`[session] expiry cleanup failed: ${errorMessage(error)}`)
      })
    },
    onRestored: snapshot => authBroadcaster.onSessionRestored(snapshot),
    safeStorage,
    spiritagentHome,
    userDataDir: app.getPath('userData')
  })

  const assetDiskCache = createAssetDiskCache({ spiritagentHome })

  const readBackendAsset = createBackendAssetReader({
    assetDiskCache,
    assetFetchTimeoutMs: ASSET_FETCH_TIMEOUT_MS,
    getPublicBaseUrl: () =>
      ensureBackendSession().getSelectedAccount()?.baseUrl ?? readStoredBackendUrl(spiritagentHome),
    fetchImpl: electronFetch,
    getCurrentAuth: sessionRuntime.getCurrentAuth,
    getSelectedAccountId: () => ensureBackendSession().getSelectedAccount()?.id ?? null
  })

  const sessionHistoryDiskCache = createSessionHistoryDiskCache({ spiritagentHome })
  const voicePlaybackStore = createVoicePlaybackStore({ spiritagentHome })

  const mediaIpc = registerMediaIpc({
    spiritagentHome,
    prepareAudioOutput: audioOutput.prepare,
    invokeApi: backendHttp.invoke,
    getCurrentAuth: sessionRuntime.getCurrentAuth,
    ipcMain,
    log: rememberLog
  })

  const runnerHost = createRunnerHost({
    beginLockProbe: surfaces.beginLockProbe,
    createRunnerBridge,
    createRunnerProcess,
    createRunnerWsServer,
    installedPython: isPackaged ? installedRunnerPython(resolveInstallHome(), process.resourcesPath) : null,
    ensureBackendSession,
    fileExists,
    getMainWindow,
    rememberLog,
    spiritagentHome
  })

  const gatewayRuntime = createDesktopGateway({
    getCurrentAuth: sessionRuntime.getCurrentAuth,
    getTools: runnerHost.getTools,
    dispatchCall: runnerHost.dispatchCall,
    queryCall: runnerHost.queryCall,
    cancelCall: runnerHost.cancelCall,
    mintWsTicket: backendHttp.mintWsTicket,
    syncTimezone: async (baseUrl, token) => {
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone

      if (timezone) {
        await backendHttp.invoke(baseUrl, token, 'config.put_config', { body: { config: { timezone } } })
      }
    },
    onState: (snapshot, authSessionId) =>
      broadcastToRenderers('spiritagent:gateway:state-changed', { ...snapshot, authSessionId }),
    onEvent: (event, authSessionId, readers) =>
      broadcastExcept(readers, 'spiritagent:gateway:event', { event, authSessionId }),
    onExpired: authSessionId => broadcastToRenderers('spiritagent:auth:session-expired', authSessionId),
    log: rememberLog
  })

  runnerHost.onStatus(event =>
    gatewayRuntime.runnerStatus(event.type === 'running' || event.type === 'runner_ready' ? (event.tools ?? []) : [])
  )
  powerMonitor.on('resume', () => gatewayRuntime.reconnect())
  app.on('before-quit', () => gatewayRuntime.close())

  const appQuit = installAppQuit({
    app,
    cleanupShortcuts,
    destroyTray,
    flushConfig: async () => {
      await Promise.all([configSync.flush(), zoomPersistence.flush(), sessionHistoryDiskCache.flush()])
    },
    flushLog: desktopLogger.flush,
    flushPlayback: () => voicePlaybackStore.flush(),
    stopAudioOutput: audioOutput.dispose,
    log: rememberLog,
    restoreDesktop: presentation.dispose,
    runnerStopTimeoutMs: RUNNER_PROCESS_STOP_TIMEOUT_MS,
    stopRunner: runnerHost.shutdown
  })

  const start = async (actions: ReturnType<typeof registerAuthIpc>): Promise<void> => {
    authActions = actions
    await app.whenReady()

    if (appQuit.isQuitting()) {
      return
    }

    void audioOutput.prepare().catch(error => rememberLog(`[audio-output] Startup failed: ${String(error)}`))

    ensureBackendSession()
    await presentation.initialize()
    surfaces.watchSystemEvents()
    menu.installApplicationMenu()
    windowHandlers.installSessionHandlers()
    windowHandlers.installContentSecurityPolicy()
    windowHandlers.configureSpellChecker(app)
    syncShortcutsFromConfig()

    if (appQuit.isQuitting()) {
      return
    }

    createSpriteWindow()

    const trayDeps = {
      app,
      createWindow: createSpriteWindow,
      dialog,
      ensureBackendSession,
      getAppIconPath,
      getMainWindow,
      Menu,
      nativeImage,
      presentation,
      rememberLog,
      removeAccount: actions.removeAccount,
      switchAccount: actions.switchAccount,
      Tray,
      getIsQuitting: () => appQuit.isQuitting(),
      surfaces
    }

    installTray(trayDeps)
    registerSingleInstanceForwarder(trayDeps)
    // 早期第二实例事件须在 installTray 写入托盘依赖后兑现：showMainWindow 依赖它。
    singleInstance.replayEarlySecondInstance(showMainWindow)

    if (!isPackaged && process.connected) {
      process.send?.({ event: 'spiritagent:dev-ready' }, error => {
        if (error) {
          rememberLog(`[dev] launcher readiness failed: ${error.message}`)
        }
      })
    }

    app.on('activate', showMainWindow)
  }

  if (!isPackaged && process.connected) {
    process.on('message', (message: unknown) => {
      if (
        !message ||
        typeof message !== 'object' ||
        !('command' in message) ||
        message.command !== 'spiritagent:dev-restart' ||
        Object.keys(message).length !== 1
      ) {
        return
      }

      rememberLog('[dev] graceful restart requested')
      app.quit()
    })
    process.once('disconnect', () => {
      rememberLog('[dev] launcher disconnected, requesting normal exit')
      app.quit()
    })
  }

  return {
    assetDiskCache,
    authBroadcaster,
    backendHttp,
    configSync,
    ensureBackendSession,
    getMainWindow,
    gatewayRuntime,
    mediaIpc,
    presentation,
    publishUiTheme,
    readBackendAsset,
    rememberLog,
    runnerHost,
    sessionHistoryDiskCache,
    sessionRuntime,
    showMainWindow,
    spiritagentHome,
    surfaces,
    voicePlaybackStore,
    start
  }
}
