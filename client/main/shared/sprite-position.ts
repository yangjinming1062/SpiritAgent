import path from 'node:path'

import type { BrowserWindow, Point } from 'electron'

import type { DesktopSpriteRestPosition } from '@ipc/contracts'

import { isRecord } from '../../../shared/is-record'

import { isFiniteNumber, readWindowPreferences } from './utils'

const POSITION_FILE = 'companion-position.json'

// 系统光标与内容矩形均为 DIP，渲染层的 clientX/Y 属于缩放后的 CSS 像素。
export function spriteCursor(win: BrowserWindow, cursor: Point): Point {
  const bounds = win.getContentBounds()
  const zoom = win.webContents.getZoomFactor()
  const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1

  return { x: (cursor.x - bounds.x) / scale, y: (cursor.y - bounds.y) / scale }
}

export function spritePositionPath(userDataDir: string): string {
  return path.join(userDataDir, POSITION_FILE)
}

export function readRestPosition(userDataDir?: string): null | DesktopSpriteRestPosition {
  if (!userDataDir) {
    return null
  }

  const parsed = readWindowPreferences(spritePositionPath(userDataDir))

  if (!isFiniteNumber(parsed.x) || !isFiniteNumber(parsed.y)) {
    return null
  }

  const next: DesktopSpriteRestPosition = { x: parsed.x, y: parsed.y }
  const origin = parsed.origin

  if (isRecord(origin) && isFiniteNumber(origin.x) && isFiniteNumber(origin.y)) {
    next.origin = { x: origin.x, y: origin.y }
  }

  return next
}
