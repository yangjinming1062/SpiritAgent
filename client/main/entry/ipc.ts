import { app, clipboard, dialog, ipcMain, nativeImage, screen, type WebContents } from 'electron'

import { registerAuthIpc, registerDesktopAccountIpc } from '../ipc/auth'
import { registerClipboardIpc } from '../ipc/clipboard'
import { registerConnectionIpc } from '../ipc/connection'
import { registerDesktopDock } from '../ipc/desktop-dock'
import { clearPendingFeed, registerFilesIpc } from '../ipc/files'
import { registerGatewayIpc } from '../ipc/gateway'
import { registerLogIpc } from '../ipc/log'
import { registerPrefsIpc } from '../ipc/prefs'
import { registerVoiceCallIpc } from '../ipc/realtime-voice'
import { registerRunnerConfigIpc } from '../ipc/runner-config'
import { registerSessionHistoryIpc } from '../ipc/session-history'
import { registerShortcutsIpc } from '../ipc/shortcuts'
import { registerSpriteIpc } from '../ipc/sprite'
import { registerSystemIpc } from '../ipc/system'
import { registerVoicePlaybackIpc } from '../ipc/voice-playback'
import { openSurfaceFromTray, showActivation, toggleMainWindow } from '../lifecycle/tray'
import { isSenderWindow } from '../security/ipc-trust'
import { clearUserSelectedPaths } from '../security/user-selected-paths'

import type { EntryServices } from './services'

/** IPC 注册表：只把通道接到服务，不构造服务。 */
export function registerEntryIpc(services: EntryServices): ReturnType<typeof registerAuthIpc> {
  const {
    assetDiskCache,
    authBroadcaster,
    backendHttp,
    configSync,
    ensureBackendSession,
    gatewayRuntime,
    getMainWindow,
    mediaIpc,
    presentation,
    publishUiTheme,
    readBackendAsset,
    rememberLog,
    runnerHost,
    sessionHistoryDiskCache,
    sessionRuntime,
    spiritagentHome,
    surfaces,
    voicePlaybackStore
  } = services

  const currentSessionId = () => ensureBackendSession().getSession()?.sessionId ?? null

  const isSettingsSender = (sender: WebContents) =>
    surfaces.isSurfaceSender(sender) || presentation.isDesktopSender(sender)

  registerSystemIpc({ electron: { app }, ipcMain })
  registerPrefsIpc({
    currentSessionId,
    publishTheme: publishUiTheme,
    applyServerVoice: payload =>
      configSync.applyServerVoice(payload.accountId, payload.voiceId, () => {
        const session = ensureBackendSession().getSession()

        return session?.accountId === payload.accountId && session.sessionId === payload.authSessionId
      }),
    ipcMain,
    log: rememberLog
  })

  registerDesktopDock({
    ipcMain,
    userData: spiritagentHome,
    isDesktopSender: presentation.isDesktopSender,
    getDesktopWindow: presentation.getWindow,
    getRunningApplications: presentation.getRunningApplications,
    onRunningApplicationsChanged: presentation.onRunningApplicationsChanged,
    captureEligibility: presentation.captureApplicationEligibility,
    refreshApplications: presentation.refreshApplications,
    setDockPreview: presentation.setDockPreview,
    activateExternal: presentation.activateExternal,
    launchExternal: presentation.launchExternal,
    closeExternal: presentation.closeExternal,
    getJumpListTasks: presentation.getJumpListTasks,
    activateJumpListTask: presentation.activateJumpListTask
  })

  registerShortcutsIpc({
    ipcMain,
    currentSessionId,
    isSettingsSender,
    rememberLog,
    toggleSurface: () => void openSurfaceFromTray(true),
    toggleMainWindow
  })
  registerClipboardIpc({
    authIdentity: currentSessionId,
    electron: { clipboard, dialog, getMainWindow, nativeImage },
    ipcMain
  })
  registerLogIpc({ ipcMain, log: rememberLog })
  registerFilesIpc({
    electron: { dialog, getMainWindow },
    authIdentity: currentSessionId,
    isFeedSender: sender => isSenderWindow(sender, getMainWindow()),
    isFeedReceiver: isSettingsSender,
    ipcMain
  })
  registerConnectionIpc({
    assetDiskCache,
    invokeApi: backendHttp.invoke,
    gateway: gatewayRuntime,
    sessionHistoryDiskCache,
    getCurrentAuth: sessionRuntime.getCurrentAuth,
    getSelectedAccountId: () => ensureBackendSession().getSelectedAccount()?.id ?? null,
    ipcMain,
    readAsset: readBackendAsset
  })

  registerGatewayIpc({
    ipcMain,
    gateway: gatewayRuntime,
    isPresenceSender: sender => isSenderWindow(sender, getMainWindow())
  })

  registerVoiceCallIpc({
    ipcMain,
    gateway: gatewayRuntime,
    isSender: sender => isSenderWindow(sender, getMainWindow()) || isSettingsSender(sender)
  })

  const authActions = registerAuthIpc({
    clearAccountCaches: async accountId => {
      presentation.clearUiState(accountId)
      await Promise.all([
        configSync.forgetAccount(accountId),
        assetDiskCache.clear(accountId),
        mediaIpc.clearAccountCache(accountId),
        sessionHistoryDiskCache.clear(accountId),
        voicePlaybackStore.clear(accountId)
      ])
    },
    deps: {
      beforeAccountSwitch: presentation.captureUiState,
      broadcastAuthChanged: authBroadcaster.broadcastAuthChanged,
      buildClientContext: sessionRuntime.buildClientContext,
      ensureBackendSession,
      getSessionAfterRestore: sessionRuntime.getSessionAfterRestore,
      log: rememberLog,
      onAccountIdentityChanged: async () => {
        clearPendingFeed()
        clearUserSelectedPaths()

        try {
          await presentation.accountChanged()
          await surfaces.closeSurface()
        } finally {
          services.showMainWindow()
        }
      },
      spiritagentHome
    },
    ipcMain
  })

  registerSessionHistoryIpc({
    ensureBackendSession,
    ipcMain,
    sessionHistoryDiskCache
  })
  registerVoicePlaybackIpc({
    ensureBackendSession,
    ipcMain,
    store: voicePlaybackStore
  })
  runnerHost.registerIpc(ipcMain)
  registerRunnerConfigIpc({
    ipcMain,
    currentSessionId,
    isSettingsSender,
    getTools: runnerHost.getTools
  })
  registerSpriteIpc({
    deps: {
      getSpriteWindow: getMainWindow,
      isSettingsSender,
      stageAvailable: () => presentation.getState().effectiveMode !== 'desktop',
      getUserDataDir: () => app.getPath('userData'),
      log: rememberLog,
      screen
    },
    ipcMain
  })

  registerDesktopAccountIpc({
    deps: {
      dialog,
      ensureBackendSession,
      isDesktopSender: isSettingsSender,
      addAccount: showActivation,
      quitApp: () => app.quit(),
      removeAccount: authActions.removeAccount,
      switchAccount: authActions.switchAccount
    },
    ipcMain
  })

  return authActions
}
