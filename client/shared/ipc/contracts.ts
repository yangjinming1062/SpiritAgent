import type {
  AvatarOrbitAction,
  AvatarOrbitFrame,
  AvatarOrbitNotice,
  AvatarOrbitRequest
} from '../desktop-avatar-orbit'

import type {
  DesktopActivatePayload,
  DesktopApiInvoke,
  DesktopAuthBroadcast,
  DesktopAuthSnapshot,
  SpiritAgentSelectPathsOptions
} from './contracts/account'
import type {
  DesktopPrefsHydrated,
  DesktopServerVoiceSelection,
  DesktopShortcutsSetPayload,
  DesktopShortcutsState,
  DesktopSpritePosition,
  DesktopSpriteRestPosition,
  DesktopSpriteScalePayload,
  DesktopSurfaceChangedEvent,
  DesktopUiThemeBroadcast,
  DesktopVersionInfo,
  SpiritAgentPrefsSet,
  SurfaceCompanionPreference
} from './contracts/desktop'
import type {
  AttachmentVideoUploadPayload,
  AttachmentVideoUploadResult,
  AudioUploadPayload,
  AudioUploadResult,
  DesktopAssetRequest,
  MediaTtsPayload,
  VoicePlaybackChanged,
  VoicePlaybackPatch,
  VoicePlaybackRemoval,
  VoicePlaybackScope,
  VoicePlaybackSnapshot,
  VoicePlaybackUpdate,
  VoiceSampleUploadPayload,
  VoiceSampleUploadResult
} from './contracts/media'
import type { VoiceConnectionEvent, VoiceConnectionRequest } from './contracts/realtime'
import type {
  DesktopActivity,
  DesktopRunnerState,
  DesktopRunnerStatusEvent,
  RunnerConfigPatch,
  RunnerSettings,
  SettingsSaveResult,
  ToolsetId,
  ToolsetResult
} from './contracts/runner'
import type {
  DesktopApiResult,
  DesktopGatewayEvent,
  DesktopGatewaySnapshot,
  DesktopPresenceRequest,
  SessionHistorySnapshot
} from './contracts/session'
import type {
  DesktopSurfaceOpenPayload,
  MainUiStateSnapshot,
  MainUiStateUpdate,
  UiInputBusyState,
  UiStateReply,
  UiStateRequest
} from './contracts/ui-state'
import type {
  AppNavigationTarget,
  DesktopAccount,
  DesktopBackgroundPlayback,
  DesktopBackgroundRequest,
  DesktopBackgroundUpdate,
  DesktopMediaBytes,
  DesktopTrayLayout,
  DockCatalog,
  DockPreviewRequest,
  DockPreviewSelection,
  DockState,
  DockTask,
  PresentationMode,
  PresentationState
} from './desktop-presentation'

export * from './contracts/account'
export * from './contracts/desktop'
export * from './contracts/media'
export * from './contracts/realtime'
export * from './contracts/runner'
export * from './contracts/session'
export * from './contracts/ui-state'
export * from './desktop-presentation'
export * from './ui-state'

// 定义跨进程传递的参数与结果。主进程可异步实现，窗口统一通过 Promise 读取。
export interface IpcInvokeContract {
  'spiritagent:presentation:set-ignore-mouse-events': (payload: { ignore: boolean; forward?: boolean }) => void
  'spiritagent:presentation:get-state': () => PresentationState
  'spiritagent:presentation:request-accessibility': () => PresentationState
  'spiritagent:presentation:set-mode': (mode: PresentationMode) => PresentationState
  'spiritagent:presentation:set-display': (id: number) => PresentationState
  'spiritagent:presentation:report-ready': () => void
  'spiritagent:presentation:focus': (epoch: number) => boolean
  'spiritagent:presentation:heartbeat': () => void
  'spiritagent:presentation:host-ready': () => void
  'spiritagent:presentation:set-background': (background: DesktopBackgroundRequest) => void
  'spiritagent:presentation:set-tray-layout': (payload: DesktopTrayLayout) => void
  'spiritagent:avatar-orbit:set': (request: AvatarOrbitRequest) => void
  'spiritagent:avatar-orbit:ready': () => void
  'spiritagent:avatar-orbit:painted': (id: number) => void
  'spiritagent:avatar-orbit:action': (id: number, action: AvatarOrbitAction) => void
  'spiritagent:dock:get-state': () => DockState
  'spiritagent:dock:catalog': (force?: boolean, revision?: number) => DockCatalog
  'spiritagent:dock:catalog-icons': (ids: string[]) => Record<string, string | null>
  'spiritagent:dock:add-from-catalog': (ids: string[]) => DockState
  'spiritagent:dock:add-from-files': () => DockState
  'spiritagent:dock:add-dropped': (paths: string[]) => DockState
  'spiritagent:dock:set-preview': (request: DockPreviewRequest) => void
  'spiritagent:dock:activate': (id: string, windowId?: string, previewRequestId?: number) => void
  'spiritagent:dock:activate-catalog': (catalogId: string) => void
  'spiritagent:dock:launch': (id: string) => void
  'spiritagent:dock:close-windows': (id: string, windowIds: string[]) => void
  'spiritagent:dock:pin': (runningId: string, beforeEntryId?: string) => DockState
  'spiritagent:dock:reorder': (ids: string[]) => DockState
  'spiritagent:dock:remove': (id: string) => DockState
  'spiritagent:dock:repair-with-catalog': (entryId: string, catalogId: string) => DockState
  'spiritagent:dock:repair-with-files': (entryId: string) => DockState
  'spiritagent:dock:tasks': (entryId: string) => DockTask[]
  'spiritagent:dock:activate-task': (entryId: string, taskId: string) => void
  'spiritagent:desktop:accounts': () => DesktopAccount[]
  'spiritagent:desktop:switch-account': (id: string) => void
  'spiritagent:desktop:add-account': () => void
  'spiritagent:desktop:remove-account': (id: string) => void
  'spiritagent:desktop:quit': () => void
  'spiritagent:background:ready': () => void
  'spiritagent:background:acknowledge': (playback: DesktopBackgroundPlayback) => void

  // 连接与启动
  'spiritagent:gateway:presence': (request: DesktopPresenceRequest) => void
  'spiritagent:gateway:get-state': (authSessionId: string) => DesktopGatewaySnapshot
  'spiritagent:voice:connect': (payload: VoiceConnectionRequest) => void
  'spiritagent:voice:send': (callKey: string, data: string | Uint8Array) => void
  'spiritagent:voice:close': (callKey: string) => void
  'spiritagent:voice:busy': () => boolean

  // 鉴权
  'spiritagent:auth:activate': (payload: DesktopActivatePayload) => DesktopAuthSnapshot
  'spiritagent:auth:refresh': () => DesktopAuthSnapshot
  'spiritagent:auth:logout': (sessionId: string) => {
    backendUnreachable?: boolean
    error?: string
    ignored?: boolean
    ok: boolean
  }
  'spiritagent:auth:get-session': () => DesktopAuthSnapshot | null

  // 唯一主窗口
  'spiritagent:surface:open': (payload: DesktopSurfaceOpenPayload) => void
  'spiritagent:surface:close': () => void
  'spiritagent:surface:minimize': () => void
  'spiritagent:surface:maximize': () => void
  'spiritagent:surface:call-layout': (payload: { active: boolean }) => void
  'spiritagent:surface:get-state': () => DesktopSurfaceChangedEvent
  'spiritagent:surface:set-companion': (preference: SurfaceCompanionPreference) => DesktopSurfaceChangedEvent
  'spiritagent:surface:companion-visibility': (payload: {
    authSessionId: string
    visible: boolean
  }) => DesktopSurfaceChangedEvent
  'spiritagent:surface:set-ignore-mouse-events': (payload: { forward?: boolean; ignore: boolean }) => void

  'spiritagent:ui-state:get': (authSessionId: string) => MainUiStateSnapshot | null
  'spiritagent:ui-state:update': (payload: MainUiStateUpdate) => number
  'spiritagent:ui-state:ready': (authSessionId: string, revision: number) => boolean
  'spiritagent:ui-state:input-busy': (authSessionId: string, state: UiInputBusyState) => void
  'spiritagent:ui-state:reply': (reply: UiStateReply) => void

  // 后端 API 代理
  'spiritagent:api': DesktopApiInvoke
  'spiritagent:api:asset': (request: DesktopAssetRequest & { cacheOnly?: boolean }) => string | null
  'spiritagent:api:asset-buffer': (request: DesktopAssetRequest) => DesktopMediaBytes

  // 会话历史本地缓存：请求携带发起时的鉴权会话，主进程核对后按账户隔离。
  'spiritagent:session-history:get': (sessionId: string, authSessionId: string) => SessionHistorySnapshot | null
  'spiritagent:session-history:save': (
    sessionId: string,
    snapshot: SessionHistorySnapshot,
    authSessionId: string
  ) => void
  'spiritagent:session-history:remove': (sessionId: string, authSessionId: string) => void

  'spiritagent:voice-playback:get': (scope: VoicePlaybackScope) => VoicePlaybackSnapshot | null
  'spiritagent:voice-playback:update': (update: VoicePlaybackUpdate) => VoicePlaybackPatch | null
  'spiritagent:voice-playback:remove': (removal: VoicePlaybackRemoval) => VoicePlaybackSnapshot | null

  // 文件 / 剪贴板 / 日志
  'spiritagent:readFileDataUrl': (filePath: string) => string
  'spiritagent:readImageForAttach': (filePath: string) => string
  'spiritagent:registerUserSelectedPaths': (paths: string[], authSessionId: string) => void
  /** 精灵窗投喂的混合文件路径信箱，由当前合资格对话视图取走。 */
  'spiritagent:chat:set-pending-feed': (paths: string[], authSessionId: string, sessionId: string) => void
  'spiritagent:chat:take-pending-feed': (
    authSessionId: string,
    sessionId: string,
    received: string | null
  ) => { id: string; paths: string[] } | null
  'spiritagent:selectPaths': (options?: SpiritAgentSelectPathsOptions) => string[]
  'spiritagent:writeClipboard': (text: string) => boolean
  /** 把 data: 或用户已选 file: 图片写入系统剪贴板。 */
  'spiritagent:copyImage': (payload: { url: string }) => boolean
  /** 将 data:/file:（须用户已选）图片另存到用户选择的路径；取消时返回 false。 */
  'spiritagent:saveImage': (payload: { defaultName?: string; url: string }) => boolean
  'spiritagent:log:emit': (payload: { args: unknown[]; level: 'error' | 'info' | 'warn'; scope: string }) => void
  'spiritagent:version': () => DesktopVersionInfo

  // Runner
  'spiritagent:runner:activity': (authSessionId: string) => DesktopActivity
  'spiritagent:runner:get-state': () => DesktopRunnerState
  'spiritagent:runner-config:read': (
    authSessionId: string
  ) => { config: RunnerSettings; ok: true } | { error: string; ok: false }
  'spiritagent:runner-config:patch': (patch: RunnerConfigPatch) => SettingsSaveResult

  'spiritagent:toolsets:list': (authSessionId: string) => ToolsetResult
  'spiritagent:toolset:set-enabled': (payload: {
    authSessionId: string
    enabled: boolean
    id: ToolsetId
  }) => ToolsetResult

  // 媒体
  'spiritagent:media:prepare-output': () => void
  'spiritagent:media:audio-upload': (payload: AudioUploadPayload) => DesktopApiResult<AudioUploadResult>
  'spiritagent:media:voice-sample-upload': (
    payload: VoiceSampleUploadPayload
  ) => DesktopApiResult<VoiceSampleUploadResult>
  'spiritagent:media:tts': (payload: MediaTtsPayload) => DesktopApiResult<DesktopMediaBytes>
  'spiritagent:media:tts-cancel': (requestId: string) => void
  'spiritagent:media:video-upload': (
    payload: AttachmentVideoUploadPayload
  ) => DesktopApiResult<AttachmentVideoUploadResult>

  // 偏好与快捷键
  'spiritagent:prefs:set': (payload: SpiritAgentPrefsSet) => boolean
  'spiritagent:prefs:apply-server-voice': (payload: DesktopServerVoiceSelection) => boolean
  'spiritagent:shortcuts:get': () => DesktopShortcutsState
  'spiritagent:shortcuts:set': (payload: DesktopShortcutsSetPayload) => DesktopShortcutsState

  // 精灵窗口
  'spiritagent:sprite:hide': () => void
  'spiritagent:sprite:set-ignore-mouse-events': (payload: { forward?: boolean; ignore: boolean }) => void
  'spiritagent:sprite:get-position': () => null | DesktopSpriteRestPosition
  'spiritagent:sprite:set-position': (payload: DesktopSpritePosition) => void
  'spiritagent:sprite:reset-position': () => void
  'spiritagent:sprite:set-default-scale': (payload: DesktopSpriteScalePayload) => void
  'spiritagent:sprite:move-to-cursor-display': () => null | { from: DesktopSpritePosition; to: DesktopSpritePosition }
}

// 主进程推送给窗口的事件。
export interface IpcEventContract {
  'spiritagent:presentation:changed': [payload: PresentationState]
  'spiritagent:presentation:pointer-position': [payload: { x: number; y: number }]
  'spiritagent:avatar-orbit:frame': [payload: AvatarOrbitFrame | null]
  'spiritagent:avatar-orbit:notice': [payload: AvatarOrbitNotice]
  'spiritagent:dock:changed': [payload: DockState]
  'spiritagent:dock:preview-selected': [payload: DockPreviewSelection]
  'spiritagent:desktop:navigate': [payload: AppNavigationTarget]
  'spiritagent:background:media': [payload: DesktopBackgroundUpdate]
  'spiritagent:presentation:background-playback': [payload: DesktopBackgroundPlayback]

  'spiritagent:voice-playback:changed': [payload: VoicePlaybackChanged]
  'spiritagent:auth:changed': [payload: DesktopAuthBroadcast]
  'spiritagent:auth:session-expired': [sessionId: string]
  'spiritagent:prefs-sync-failed': [accountId: string]
  'spiritagent:prefs-hydrated': [payload: DesktopPrefsHydrated]
  'spiritagent:runner:status': [payload: DesktopRunnerStatusEvent]
  'spiritagent:shortcuts:changed': [payload: DesktopShortcutsState]
  'spiritagent:surface:changed': [payload: DesktopSurfaceChangedEvent]
  'spiritagent:surface:navigate': [payload: AppNavigationTarget]
  'spiritagent:ui-state:request': [payload: UiStateRequest]
  'spiritagent:ui-state:owner-changed': [payload: { authSessionId: string; owned: boolean }]
  'spiritagent:sprite:default-scale-changed': [payload: DesktopSpriteScalePayload]
  'spiritagent:sprite:input-sync': [payload: { reset: boolean; x: number; y: number }]
  'spiritagent:chat:pending-feed': [sessionId: string]
  'spiritagent:tray:activate': []
  'spiritagent:tray:reset-position': []
  'spiritagent:ui-theme-changed': [payload: DesktopUiThemeBroadcast]
  'spiritagent:gateway:state-changed': [payload: DesktopGatewaySnapshot & { authSessionId: string }]
  'spiritagent:gateway:event': [payload: { event: DesktopGatewayEvent; authSessionId: string }]
  'spiritagent:voice:event': [payload: VoiceConnectionEvent]
}

export type IpcChannel = keyof IpcInvokeContract
export type IpcEventChannel = keyof IpcEventContract
