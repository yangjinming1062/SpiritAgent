import type { SpiritAgentUiTheme } from './ipc/contracts/desktop'

export const AVATAR_ORBIT_APPS = ['creation', 'life', 'chat', 'companion', 'settings'] as const
export type AvatarOrbitApp = (typeof AVATAR_ORBIT_APPS)[number]
export type AvatarOrbitFocus = AvatarOrbitApp | 'close-window' | null

export interface AvatarOrbitPoint {
  x: number
  y: number
}

export interface AvatarOrbitSize {
  width: number
  height: number
}

export type AvatarOrbitRect = AvatarOrbitPoint & AvatarOrbitSize

export interface AvatarOrbitGeometry {
  anchor: AvatarOrbitRect
  viewport: AvatarOrbitSize
  iconSize: number
}

export interface AvatarOrbitEntry {
  title: string
  label: string
  current: boolean
  running: boolean
  minimized: boolean
  unread: boolean
}

export interface AvatarOrbitView {
  entries: Record<AvatarOrbitApp, AvatarOrbitEntry>
  listLabel: string
  closeLabel: string
  theme: SpiritAgentUiTheme
  hovered: AvatarOrbitApp | null
  focused: AvatarOrbitFocus
  menu: AvatarOrbitApp | null
}

export interface AvatarOrbitRequest {
  epoch: number
  id: number
  content: { geometry: AvatarOrbitGeometry; view: AvatarOrbitView } | null
}

export interface AvatarOrbitFrame {
  id: number
  layout: ReturnType<typeof getAvatarOrbitLayout>
  view: AvatarOrbitView
}

export type AvatarOrbitAction = {
  kind: 'activate' | 'context-menu' | 'close-window'
  app: AvatarOrbitApp
}

export type AvatarOrbitNotice = { id: number } & (
  | { kind: 'dismissed' | 'failed' }
  | { kind: 'pointer'; inside: boolean; hovered: AvatarOrbitApp | null }
  | { kind: 'action'; action: AvatarOrbitAction }
)

const ANGLES = [150, 120, 90, 60, 30]
const MENU_GAP = 12
const MENU_SIZE = { width: 200, height: 46 }
const TOOLTIP_WIDTH = 180
const SHADOW_INSET = 24

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max))
}

export function isAvatarOrbitApp(value: unknown): value is AvatarOrbitApp {
  return AVATAR_ORBIT_APPS.some(app => app === value)
}

export function avatarOrbitContains(rect: AvatarOrbitRect, point: AvatarOrbitPoint): boolean {
  return point.x >= rect.x && point.x < rect.x + rect.width && point.y >= rect.y && point.y < rect.y + rect.height
}

export function avatarOrbitMenuCorridor(rect: AvatarOrbitRect): AvatarOrbitRect {
  return { ...rect, height: rect.height + MENU_GAP }
}

/** 桌面视口内的 DIP。两处渲染和原生命中共用同一组按钮矩形。 */
export function getAvatarOrbitLayout({ anchor, viewport, iconSize }: AvatarOrbitGeometry) {
  const centerX = anchor.x + anchor.width / 2
  const centerY = anchor.y + anchor.height / 2
  const radius = Math.max(96, Math.round(iconSize * 2.5))

  const slots = AVATAR_ORBIT_APPS.map((app, index) => {
    const angle = (ANGLES[index] * Math.PI) / 180
    const x = centerX + radius * Math.cos(angle)
    const y = Math.round(centerY - radius * Math.sin(angle) - iconSize / 2)
    const button = { x: Math.round(x - iconSize / 2), y, width: iconSize, height: iconSize }
    const menuWidth = Math.min(MENU_SIZE.width, viewport.width - 32)

    return {
      app,
      button,
      hint: { x: clamp(x, TOOLTIP_WIDTH / 2, viewport.width - TOOLTIP_WIDTH / 2), y: Math.max(32, y - 8) },
      menu: {
        ...MENU_SIZE,
        width: menuWidth,
        x: Math.round(clamp(x - menuWidth / 2, 16, viewport.width - menuWidth - 16)),
        y: Math.max(0, y - MENU_GAP - MENU_SIZE.height)
      }
    }
  })

  const fanLeft = Math.min(...slots.map(slot => slot.button.x))
  const fanRight = Math.max(...slots.map(slot => slot.button.x + slot.button.width))
  const fanTop = Math.min(...slots.map(slot => slot.button.y))
  const fan = { x: fanLeft, y: fanTop, width: fanRight - fanLeft, height: centerY - iconSize / 2 - fanTop }

  const left = Math.max(0, Math.floor(Math.min(fanLeft, ...slots.map(slot => slot.menu.x)) - SHADOW_INSET))
  const top = Math.max(0, Math.min(...slots.map(slot => slot.menu.y)) - SHADOW_INSET)

  const right = Math.min(
    viewport.width,
    Math.ceil(Math.max(fanRight, ...slots.map(slot => slot.menu.x + slot.menu.width)) + SHADOW_INSET)
  )

  const bottom = Math.min(viewport.height, Math.ceil(fan.y + fan.height + SHADOW_INSET))

  return { anchor, fan, slots, bounds: { x: left, y: top, width: right - left, height: bottom - top } }
}
