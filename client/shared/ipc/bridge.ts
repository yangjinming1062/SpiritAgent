import type { DesktopApiInvoke, IpcEventContract, IpcInvokeContract } from './contracts'

type EventChannel = keyof IpcEventContract
type Listener<C extends EventChannel> = (event: unknown, ...payload: IpcEventContract[C]) => void

interface PreloadIpc {
  invoke(channel: keyof IpcInvokeContract, ...args: unknown[]): Promise<unknown>
  on<C extends EventChannel>(channel: C, listener: Listener<C>): void
  removeListener<C extends EventChannel>(channel: C, listener: Listener<C>): void
}

// 通道在 preload 装配时固定。窗口只拿到下方列出的操作，订阅回调只接收业务载荷。
function channelBindings(ipc: PreloadIpc) {
  const request =
    <C extends keyof IpcInvokeContract>(channel: C) =>
    (...args: Parameters<IpcInvokeContract[C]>) =>
      ipc.invoke(channel, ...args) as Promise<Awaited<ReturnType<IpcInvokeContract[C]>>>

  const subscribe =
    <C extends EventChannel>(channel: C) =>
    (callback: (...payload: IpcEventContract[C]) => void) => {
      const listener: Listener<C> = (_event, ...payload) => callback(...payload)
      ipc.on(channel, listener)

      return () => {
        ipc.removeListener(channel, listener)
      }
    }

  return { request, subscribe }
}

export function createDesktopBridge(ipc: PreloadIpc, platform: string, droppedPaths: (files: File[]) => string[]) {
  const { request, subscribe } = channelBindings(ipc)
  const addPaths = request('spiritagent:dock:add-dropped')

  return {
    platform,
    getDroppedPaths: async (files: File[], authSessionId: string) => {
      const paths = droppedPaths(files)
      await request('spiritagent:registerUserSelectedPaths')(paths, authSessionId)

      return paths
    },
    uiState: {
      get: request('spiritagent:ui-state:get'),
      update: request('spiritagent:ui-state:update'),
      ready: request('spiritagent:ui-state:ready'),
      inputBusy: request('spiritagent:ui-state:input-busy'),
      reply: request('spiritagent:ui-state:reply'),
      onRequest: subscribe('spiritagent:ui-state:request'),
      onOwnerChanged: subscribe('spiritagent:ui-state:owner-changed')
    },
    presentation: {
      setIgnoreMouseEvents: request('spiritagent:presentation:set-ignore-mouse-events'),
      getState: request('spiritagent:presentation:get-state'),
      requestAccessibility: request('spiritagent:presentation:request-accessibility'),
      setMode: request('spiritagent:presentation:set-mode'),
      setDisplay: request('spiritagent:presentation:set-display'),
      reportReady: request('spiritagent:presentation:report-ready'),
      focus: request('spiritagent:presentation:focus'),
      heartbeat: request('spiritagent:presentation:heartbeat'),
      hostReady: request('spiritagent:presentation:host-ready'),
      setBackground: request('spiritagent:presentation:set-background'),
      setTrayLayout: request('spiritagent:presentation:set-tray-layout'),
      onChanged: subscribe('spiritagent:presentation:changed'),
      onPointerPosition: subscribe('spiritagent:presentation:pointer-position'),
      onBackgroundPlayback: subscribe('spiritagent:presentation:background-playback')
    },
    avatarOrbit: {
      set: request('spiritagent:avatar-orbit:set'),
      onNotice: subscribe('spiritagent:avatar-orbit:notice')
    },
    dock: {
      getState: request('spiritagent:dock:get-state'),
      catalog: request('spiritagent:dock:catalog'),
      catalogIcons: request('spiritagent:dock:catalog-icons'),
      addFromCatalog: request('spiritagent:dock:add-from-catalog'),
      addFromFiles: request('spiritagent:dock:add-from-files'),
      addDroppedFiles: async (dropped: File[]) => addPaths(droppedPaths(dropped)),
      setPreview: request('spiritagent:dock:set-preview'),
      activate: request('spiritagent:dock:activate'),
      activateCatalog: request('spiritagent:dock:activate-catalog'),
      launch: request('spiritagent:dock:launch'),
      closeWindows: request('spiritagent:dock:close-windows'),
      pin: request('spiritagent:dock:pin'),
      reorder: request('spiritagent:dock:reorder'),
      remove: request('spiritagent:dock:remove'),
      repairWithCatalog: request('spiritagent:dock:repair-with-catalog'),
      repairWithFiles: request('spiritagent:dock:repair-with-files'),
      tasks: request('spiritagent:dock:tasks'),
      activateTask: request('spiritagent:dock:activate-task'),
      onChanged: subscribe('spiritagent:dock:changed'),
      onPreviewSelected: subscribe('spiritagent:dock:preview-selected')
    },
    desktop: {
      accounts: request('spiritagent:desktop:accounts'),
      switchAccount: request('spiritagent:desktop:switch-account'),
      addAccount: request('spiritagent:desktop:add-account'),
      removeAccount: request('spiritagent:desktop:remove-account'),
      quit: request('spiritagent:desktop:quit'),
      onNavigate: subscribe('spiritagent:desktop:navigate')
    },
    gatewayPresence: request('spiritagent:gateway:presence'),
    gatewayGetState: request('spiritagent:gateway:get-state'),
    voiceConnect: request('spiritagent:voice:connect'),
    voiceSend: request('spiritagent:voice:send'),
    voiceClose: request('spiritagent:voice:close'),
    voiceBusy: request('spiritagent:voice:busy'),
    onVoiceEvent: subscribe('spiritagent:voice:event'),
    onGatewayStateChanged: subscribe('spiritagent:gateway:state-changed'),
    onGatewayEvent: subscribe('spiritagent:gateway:event'),
    activate: request('spiritagent:auth:activate'),
    refreshSession: request('spiritagent:auth:refresh'),
    logout: request('spiritagent:auth:logout'),
    getSession: request('spiritagent:auth:get-session'),
    api: request('spiritagent:api') as DesktopApiInvoke,
    apiAsset: request('spiritagent:api:asset'),
    apiAssetBuffer: request('spiritagent:api:asset-buffer'),
    sessionHistory: {
      get: request('spiritagent:session-history:get'),
      save: request('spiritagent:session-history:save'),
      remove: request('spiritagent:session-history:remove')
    },
    voicePlayback: {
      get: request('spiritagent:voice-playback:get'),
      update: request('spiritagent:voice-playback:update'),
      remove: request('spiritagent:voice-playback:remove'),
      onChanged: subscribe('spiritagent:voice-playback:changed')
    },
    readFileDataUrl: request('spiritagent:readFileDataUrl'),
    readImageForAttach: request('spiritagent:readImageForAttach'),
    uploadVideoForAttach: request('spiritagent:media:video-upload'),
    selectPaths: request('spiritagent:selectPaths'),
    writeClipboard: request('spiritagent:writeClipboard'),
    copyImage: request('spiritagent:copyImage'),
    saveImage: request('spiritagent:saveImage'),
    log: request('spiritagent:log:emit'),
    runnerActivity: request('spiritagent:runner:activity'),
    runnerGetState: request('spiritagent:runner:get-state'),
    prefs: {
      applyServerVoice: request('spiritagent:prefs:apply-server-voice'),
      set: request('spiritagent:prefs:set')
    },
    shortcuts: {
      get: request('spiritagent:shortcuts:get'),
      onChanged: subscribe('spiritagent:shortcuts:changed'),
      set: request('spiritagent:shortcuts:set')
    },
    surface: {
      open: request('spiritagent:surface:open'),
      close: request('spiritagent:surface:close'),
      setCallLayout: request('spiritagent:surface:call-layout'),
      maximize: request('spiritagent:surface:maximize'),
      minimize: request('spiritagent:surface:minimize'),
      getState: request('spiritagent:surface:get-state'),
      setCompanion: request('spiritagent:surface:set-companion'),
      companionVisibility: request('spiritagent:surface:companion-visibility'),
      setIgnoreMouseEvents: request('spiritagent:surface:set-ignore-mouse-events'),
      onChanged: subscribe('spiritagent:surface:changed'),
      onNavigate: subscribe('spiritagent:surface:navigate')
    },
    chat: {
      onPendingFeed: subscribe('spiritagent:chat:pending-feed'),
      setPendingFeed: request('spiritagent:chat:set-pending-feed'),
      takePendingFeed: request('spiritagent:chat:take-pending-feed')
    },
    runnerConfig: {
      read: request('spiritagent:runner-config:read'),
      patch: request('spiritagent:runner-config:patch')
    },
    toolsets: {
      list: request('spiritagent:toolsets:list'),
      setEnabled: request('spiritagent:toolset:set-enabled')
    },
    media: {
      prepareOutput: request('spiritagent:media:prepare-output'),
      uploadAudio: request('spiritagent:media:audio-upload'),
      uploadVoiceSample: request('spiritagent:media:voice-sample-upload'),
      tts: request('spiritagent:media:tts'),
      cancelTts: request('spiritagent:media:tts-cancel')
    },
    sprite: {
      onDefaultScaleChanged: subscribe('spiritagent:sprite:default-scale-changed'),
      onInputSync: subscribe('spiritagent:sprite:input-sync'),
      setDefaultScale: request('spiritagent:sprite:set-default-scale'),
      resetPosition: request('spiritagent:sprite:reset-position'),
      hide: request('spiritagent:sprite:hide'),
      setIgnoreMouseEvents: request('spiritagent:sprite:set-ignore-mouse-events'),
      getPosition: request('spiritagent:sprite:get-position'),
      setPosition: request('spiritagent:sprite:set-position'),
      moveToCursorDisplay: request('spiritagent:sprite:move-to-cursor-display')
    },
    onSessionExpired: subscribe('spiritagent:auth:session-expired'),
    onAuthChanged: subscribe('spiritagent:auth:changed'),
    onRunnerStatus: subscribe('spiritagent:runner:status'),
    onTrayActivate: subscribe('spiritagent:tray:activate'),
    onTrayResetPosition: subscribe('spiritagent:tray:reset-position'),
    onUiThemeChanged: subscribe('spiritagent:ui-theme-changed'),
    onPrefsSyncFailed: subscribe('spiritagent:prefs-sync-failed'),
    onPrefsHydrated: subscribe('spiritagent:prefs-hydrated'),
    getVersion: request('spiritagent:version')
  }
}

export function createBackgroundBridge(ipc: PreloadIpc) {
  const { request, subscribe } = channelBindings(ipc)

  return {
    ready: request('spiritagent:background:ready'),
    acknowledge: request('spiritagent:background:acknowledge'),
    onMedia: subscribe('spiritagent:background:media')
  }
}

export function createAvatarOrbitBridge(ipc: PreloadIpc) {
  const { request, subscribe } = channelBindings(ipc)

  return {
    ready: request('spiritagent:avatar-orbit:ready'),
    painted: request('spiritagent:avatar-orbit:painted'),
    action: request('spiritagent:avatar-orbit:action'),
    onFrame: subscribe('spiritagent:avatar-orbit:frame')
  }
}

export type DesktopBridge = ReturnType<typeof createDesktopBridge>
export type DesktopBackgroundBridge = ReturnType<typeof createBackgroundBridge>
export type DesktopAvatarOrbitBridge = ReturnType<typeof createAvatarOrbitBridge>
