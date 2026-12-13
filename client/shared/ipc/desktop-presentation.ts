import { isRecord } from '../../../shared/is-record'
import { isResourceId } from '../../../shared/resource-id'
export type PresentationMode = 'window' | 'desktop'

export interface PresentationDisplay {
  id: number
  label: string
  isPrimary: boolean
  width: number
  height: number
}

export interface PresentationState {
  effectiveMode: PresentationMode
  status: 'inactive' | 'starting' | 'active' | 'recovering' | 'failed'
  windowInputEnabled: boolean
  failureReason: string | null
  supported: boolean
  unsupportedReason: string | null
  accessibility: { granted: boolean; requestable: boolean }
  foreground: boolean
  stageAvailable: boolean
  fullscreen: boolean
  hostWarning: string | null
  displayId: number | null
  /** 交互屏本地 DIP 坐标；原生工作区尚未就绪或已退出桌面时为空。 */
  workArea: { x: number; y: number; width: number; height: number } | null
  /** 已定位的原生托盘 DIP 尺寸；平台无嵌入托盘时为空。 */
  systemTray: { width: number; height: number; visible: boolean } | null
  displays: PresentationDisplay[]
  stageEpoch: number
  revision: number
  switchBlockedReason: string | null
}

export interface DesktopTrayLayout {
  epoch: number
  /** 测量时的视口尺寸 DIP；窗口尺寸变化后旧测量作废。 */
  viewport: { width: number; height: number } | null
  /** 交互屏本地 DIP：完整托盘占位与允许显示的底栏视口。 */
  layout: {
    bounds: { x: number; y: number; width: number; height: number }
    clip: { x: number; y: number; width: number; height: number }
  } | null
}

export interface DesktopMediaReference {
  url: string
  reload?: boolean
}

export const DESKTOP_EMPTY_PLAY_PREFIX = 'render:empty:'

export interface DesktopStageLayout {
  fit: 'contain' | 'cover'
  safeArea: [number, number, number, number]
}

/** 服务器未下发 layout 时的兜底；与后端 StageCompositionLayout 默认值一致。 */
export const DEFAULT_STAGE_LAYOUT: DesktopStageLayout = {
  fit: 'contain',
  safeArea: [0, 0, 1, 1]
}

export interface DesktopMediaBytes {
  bytes: Uint8Array
  mime: string
}

export interface DesktopBackgroundRequest {
  authSessionId: string
  video: DesktopMediaReference | null
  poster: DesktopMediaReference | null
  layout: DesktopStageLayout
  playId: string | null
  /** 成品身份：稳定 ID + 成品版本 + 呈现代次，签名 URL 不参与识别。 */
  visualId: string | null
  visualVersion: number | null
  presentationEpoch: number
  expiresAt: string | null
  kind: 'loop' | 'once'
  continuity: 'base' | 'independent'
  transition: 'natural' | 'fade'
  inputImageHash: string | null
  theme: string
  paused: boolean
  backgroundKind: 'scene' | 'cinematic'
  /** 背景已是按本地时段挑选的媒体版本；true 时壁纸不再叠加时段色调滤镜。 */
  phaseMedia: boolean
  dayPhase: 'night' | 'dawn' | 'day' | 'dusk' | null
  clear: boolean
}

export interface DesktopBackgroundTarget extends Omit<DesktopBackgroundRequest, 'authSessionId' | 'video' | 'poster'> {
  accountEpoch: number
  revision: number
  /** 仅标识媒体源，背景窗口不接收账户地址。 */
  sourceId: string | null
}

export interface DesktopBackground extends DesktopBackgroundTarget {
  video: DesktopMediaBytes | null
  poster: DesktopMediaBytes | null
}

export type DesktopBackgroundState = Pick<
  DesktopBackgroundTarget,
  'accountEpoch' | 'revision' | 'paused' | 'theme' | 'layout' | 'backgroundKind' | 'phaseMedia' | 'dayPhase'
>

// 新素材携带完整字节，同源换播只发送目标，暂停和布局只发送状态。
export type DesktopBackgroundUpdate = DesktopBackground | DesktopBackgroundTarget | DesktopBackgroundState

export interface DesktopBackgroundPlayback {
  accountEpoch: number
  revision: number
  playId: string
  status: 'first-frame' | 'started' | 'completed' | 'interrupted' | 'failed'
  error?: string
}

export interface DockWindow {
  id: string
  title: string
  minimized: boolean
}

export interface DockPreviewRequest {
  epoch: number
  requestId: number
  layout: {
    entryId: string
    anchor: { x: number; y: number; width: number; height: number }
    viewport: { width: number; height: number }
  } | null
}

export interface DockPreviewSelection {
  requestId: number
  windowId: string
}

export interface DockEntry {
  id: string
  name: string
  icon: string | null
  status: 'loading' | 'ready' | 'missing' | 'invalid'
  error?: string
  running: boolean
  windows: DockWindow[]
  canPin: boolean
}

export interface DockState {
  revision: number
  pinnedRevision: number
  pinnedError: boolean
  entries: DockEntry[]
  runningEntries: DockEntry[]
  runningStatus: 'inactive' | 'loading' | 'ready' | 'unavailable'
  runningError: string | null
}

export function validDockState(state: DockState): boolean {
  return (
    Number.isSafeInteger(state?.revision) &&
    state.revision >= 0 &&
    Number.isSafeInteger(state.pinnedRevision) &&
    state.pinnedRevision >= 0 &&
    typeof state.pinnedError === 'boolean' &&
    ['inactive', 'loading', 'ready', 'unavailable'].includes(state.runningStatus) &&
    [state.entries, state.runningEntries].every(
      items =>
        Array.isArray(items) &&
        items.every(
          item =>
            typeof item?.id === 'string' &&
            !!item.id &&
            typeof item.name === 'string' &&
            ['ready', 'loading', 'missing', 'invalid'].includes(item.status) &&
            Array.isArray(item.windows) &&
            item.windows.every(
              win => typeof win?.id === 'string' && typeof win.title === 'string' && typeof win.minimized === 'boolean'
            )
        )
    )
  )
}

/** Windows Jump List 任务的渲染层投影；启动目标与参数只保留在主进程。 */
export interface DockTask {
  description?: string
  icon: string | null
  id: string
  title: string
}

export type DockCatalogSourceKey =
  | 'start-user'
  | 'start-all'
  | 'desktop-user'
  | 'desktop-onedrive'
  | 'desktop-public'
  | 'app-paths'
  | 'apps-folder'
  | 'mac-applications'
  | 'mac-system'
  | 'mac-user'

export interface DockCatalogSource {
  key: DockCatalogSourceKey
  items: number
  ok: boolean
}

/** 目录条目只带主进程句柄；真实启动目标不出主进程。 */
export interface DockCatalogItem {
  id: string
  name: string
  detail: string
  inDock: boolean
}

export interface DockCatalog {
  revision: number
  sources: DockCatalogSource[]
  items: DockCatalogItem[]
}

export interface DesktopAccount {
  id: string
  username: string
  baseUrl: string
  active: boolean
}

export const APP_PAGES = ['chat', 'life', 'creation', 'companion', 'settings'] as const
export type AppPage = (typeof APP_PAGES)[number]
export const LIFE_SECTIONS = ['now', 'diary'] as const
export type LifeSection = (typeof LIFE_SECTIONS)[number]
export const CREATION_SECTIONS = ['home', 'visuals', 'wardrobe', 'environment', 'actions'] as const
export type CreationSection = (typeof CREATION_SECTIONS)[number]
const VISUAL_EDITORS = ['create', 'sprite', 'upload'] as const
const VISUAL_RETURN_LOCATIONS = ['home', 'visuals'] as const
export const COMPANION_SECTIONS = ['profile', 'voice', 'memory'] as const
export type CompanionSection = (typeof COMPANION_SECTIONS)[number]
export const SETTINGS_SECTIONS = ['companionship', 'appearance', 'sources', 'devices', 'advanced'] as const
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number]
export const SETTINGS_TABS = {
  companionship: ['together', 'voice'],
  advanced: ['general', 'toolsets', 'shortcuts', 'about']
} as const
export type SettingsTab = (typeof SETTINGS_TABS)[keyof typeof SETTINGS_TABS][number]

export const DEFAULT_SECTION = {
  life: 'now',
  creation: 'home',
  companion: 'profile',
  settings: 'companionship'
} as const satisfies {
  life: LifeSection
  creation: CreationSection
  companion: CompanionSection
  settings: SettingsSection
}

/** 持久位置：只描述在哪一页、哪个分区、哪个页签；不含任何定位细节。 */
export type AppLocation =
  | { page: 'chat' }
  | { page: 'life'; section: LifeSection }
  | { page: 'creation'; section: CreationSection }
  | { page: 'companion'; section: CompanionSection }
  | { page: 'settings'; section: SettingsSection; tab?: SettingsTab }

/** 瞬时定位：按页面约束的联合类型，不允许跨页携带。 */
export type PageFocus =
  | { page: 'chat'; sessionId?: string; messageKey?: string }
  | { page: 'life'; pursuitId?: string }
  | {
      page: 'creation'
      outfitId?: string
      sceneId?: string
      visualId?: string
      visualJobId?: string
      actionId?: string
      visualEditor?: (typeof VISUAL_EDITORS)[number]
      visualReturnTo?: (typeof VISUAL_RETURN_LOCATIONS)[number]
    }
  | { page: 'companion' }
  | { page: 'settings' }

export interface AppNavigationTarget {
  location: AppLocation
  focus: PageFocus
}

export const DEFAULT_APP_LOCATION: AppLocation = { page: 'chat' }
export const DEFAULT_NAVIGATION: AppNavigationTarget = {
  location: DEFAULT_APP_LOCATION,
  focus: { page: 'chat' }
}

function matches<T extends string>(values: readonly T[], value: unknown): value is T {
  return values.some(item => item === value)
}

export function normalizeAppLocation(raw: unknown): AppLocation {
  const value = isRecord(raw) ? raw : {}

  switch (value.page) {
    case 'life':
      return { page: 'life', section: matches(LIFE_SECTIONS, value.section) ? value.section : DEFAULT_SECTION.life }

    case 'creation':
      return {
        page: 'creation',
        section: matches(CREATION_SECTIONS, value.section) ? value.section : DEFAULT_SECTION.creation
      }

    case 'companion':
      return {
        page: 'companion',
        section: matches(COMPANION_SECTIONS, value.section) ? value.section : DEFAULT_SECTION.companion
      }
    case 'settings': {
      const section = matches(SETTINGS_SECTIONS, value.section) ? value.section : DEFAULT_SECTION.settings
      const tabs = (SETTINGS_TABS as Partial<Record<SettingsSection, readonly SettingsTab[]>>)[section] ?? []
      const tab = matches(tabs, value.tab) ? value.tab : undefined

      return tab ? { page: 'settings', section, tab } : { page: 'settings', section }
    }

    default:
      return DEFAULT_APP_LOCATION
  }
}

function normalizePageFocus(raw: unknown, location: AppLocation): PageFocus {
  const value = isRecord(raw) ? raw : {}

  if (value.page !== location.page) {
    return { page: location.page }
  }

  switch (location.page) {
    case 'chat':
      return {
        page: 'chat',
        sessionId: typeof value.sessionId === 'string' ? value.sessionId : undefined,
        messageKey: typeof value.messageKey === 'string' ? value.messageKey : undefined
      }

    case 'life':
      return { page: 'life', pursuitId: isResourceId(value.pursuitId) ? value.pursuitId : undefined }
    case 'creation': {
      if (location.section === 'home') {
        return { page: 'creation' }
      }

      const visualId = location.section === 'visuals' && isResourceId(value.visualId) ? value.visualId : undefined

      const visualJobId =
        location.section === 'visuals' && isResourceId(value.visualJobId) ? value.visualJobId : undefined

      const visualEditor =
        !visualId &&
        !visualJobId &&
        matches(VISUAL_EDITORS, value.visualEditor) &&
        (location.section === 'visuals' || value.visualEditor !== 'upload')
          ? value.visualEditor
          : undefined

      return {
        page: 'creation',
        outfitId: location.section === 'wardrobe' && isResourceId(value.outfitId) ? value.outfitId : undefined,
        sceneId: location.section === 'environment' && isResourceId(value.sceneId) ? value.sceneId : undefined,
        visualId,
        visualJobId,
        actionId: location.section === 'actions' && isResourceId(value.actionId) ? value.actionId : undefined,
        visualEditor,
        visualReturnTo:
          visualEditor && matches(VISUAL_RETURN_LOCATIONS, value.visualReturnTo) ? value.visualReturnTo : undefined
      }
    }

    default:
      return { page: location.page }
  }
}

/** 唯一合成点：位置与定位都先规范化；页面不一致时整体丢弃定位，不同步、不合并。 */
export function composeNavigation(location: AppLocation, focus: PageFocus | undefined): AppNavigationTarget {
  const next = normalizeAppLocation(location)

  return { location: next, focus: normalizePageFocus(focus, next) }
}

export function normalizeAppNavigation(raw: unknown): AppNavigationTarget {
  const value = isRecord(raw) ? raw : {}
  const location = normalizeAppLocation(value.location)

  return { location, focus: normalizePageFocus(value.focus, location) }
}

/** 导航 query 的唯一读写表：页面决定该页允许携带哪些定位键。 */
const NAV_QUERY_KEYS = {
  chat: ['sessionId', 'messageKey'],
  life: ['pursuitId'],
  creation: ['outfitId', 'sceneId', 'visualId', 'visualJobId', 'actionId', 'visualEditor', 'visualReturnTo'],
  companion: [],
  settings: []
} as const satisfies Record<AppPage, readonly string[]>

const SETTINGS_TAB_KEY = 'subtab'

/** 位置与定位的唯一序列化点；返回不含前导 `#` 的 hash 内容。 */
export function navigationHash(target: AppNavigationTarget): string {
  const { location, focus } = composeNavigation(target.location, target.focus)
  const section = 'section' in location ? `/${location.section}` : ''
  const query = new URLSearchParams()
  const tab = 'tab' in location ? location.tab : undefined

  if (tab) {
    query.set(SETTINGS_TAB_KEY, tab)
  }

  const values = focus as Record<string, unknown>

  for (const key of NAV_QUERY_KEYS[focus.page]) {
    const value = values[key]

    if (value !== undefined && value !== null && value !== '') {
      query.set(key, String(value))
    }
  }

  return `/${location.page}${section}${query.size ? `?${query}` : ''}`
}

/** 与 navigationHash 对称的解析点；无法识别的 hash 返回 null，由调用方保留现状。 */
export function parseNavigationHash(hash: string): AppNavigationTarget | null {
  const [path, query] = hash.replace(/^#\/?/, '').split('?')
  const [page, section] = path.split('/')

  if (!matches(APP_PAGES, page)) {
    return null
  }

  const params = new URLSearchParams(query)
  const focus: Record<string, unknown> = { page }

  for (const key of NAV_QUERY_KEYS[page]) {
    const value = params.get(key)

    if (value !== null) {
      focus[key] = value
    }
  }

  const location = normalizeAppLocation({
    page,
    section,
    tab: params.get(SETTINGS_TAB_KEY) ?? undefined
  })

  return { location, focus: normalizePageFocus(focus, location) }
}
