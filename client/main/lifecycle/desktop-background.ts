import {
  DEFAULT_STAGE_LAYOUT,
  type DesktopBackground,
  type DesktopBackgroundRequest,
  type DesktopMediaReference,
  type DesktopStageLayout,
  normalizeUiTheme
} from '@ipc/contracts'

import { isResourceId } from '../../../shared/resource-id'

function mediaReference(raw: unknown): DesktopMediaReference | null {
  if (raw === null) {
    return null
  }

  const value = raw as Partial<DesktopMediaReference> | undefined

  if (
    !value ||
    typeof value.url !== 'string' ||
    (value.reload !== undefined && typeof value.reload !== 'boolean') ||
    value.url.length > 8192 ||
    !value.url.startsWith('/api/companion/asset/')
  ) {
    throw new Error('无效桌面媒体资源。')
  }

  const pathname = decodeURIComponent(new URL(value.url, 'http://127.0.0.1').pathname)

  if (
    !pathname.startsWith('/api/companion/asset/') ||
    !pathname.slice('/api/companion/asset/'.length).trim() ||
    pathname.split('/').includes('..') ||
    pathname.includes('\0')
  ) {
    throw new Error('无效桌面媒体路径。')
  }

  return { url: value.url, reload: value.reload === true }
}

function validStageLayout(layout: Partial<DesktopStageLayout>): layout is DesktopStageLayout {
  const { safeArea } = layout

  return (
    (layout.fit === 'contain' || layout.fit === 'cover') &&
    Array.isArray(safeArea) &&
    safeArea.length === 4 &&
    safeArea.every(item => typeof item === 'number' && Number.isFinite(item) && item >= 0 && item <= 1) &&
    safeArea[0] < safeArea[2] &&
    safeArea[1] < safeArea[3]
  )
}

export function parseDesktopBackgroundRequest(raw: unknown): DesktopBackgroundRequest {
  const value = raw as Partial<DesktopBackgroundRequest> | null
  const validId = (id: unknown): boolean => id === null || isResourceId(id)
  const validVersion = (v: unknown): boolean => v === null || (Number.isSafeInteger(v) && Number(v) > 0)
  const layout = value?.layout as Partial<DesktopStageLayout> | undefined

  if (
    !value ||
    typeof value.authSessionId !== 'string' ||
    (value.playId !== null && (typeof value.playId !== 'string' || !value.playId || value.playId.length > 128)) ||
    !validId(value.visualId) ||
    !validVersion(value.visualVersion) ||
    (value.visualId === null) !== (value.visualVersion === null) ||
    !Number.isSafeInteger(value.presentationEpoch) ||
    Number(value.presentationEpoch) < 0 ||
    (value.expiresAt !== null &&
      (typeof value.expiresAt !== 'string' || !Number.isFinite(Date.parse(value.expiresAt)))) ||
    (value.kind !== 'loop' && value.kind !== 'once') ||
    !layout ||
    !validStageLayout(layout) ||
    (value.continuity !== 'base' && value.continuity !== 'independent') ||
    (value.transition !== 'natural' && value.transition !== 'fade') ||
    !(
      value.inputImageHash === null ||
      (typeof value.inputImageHash === 'string' && /^[0-9a-f]{64}$/.test(value.inputImageHash))
    ) ||
    (value.continuity === 'base' && value.inputImageHash === null) ||
    normalizeUiTheme(value.theme) !== value.theme ||
    typeof value.paused !== 'boolean' ||
    (value.backgroundKind !== 'scene' && value.backgroundKind !== 'cinematic') ||
    typeof value.phaseMedia !== 'boolean' ||
    (value.dayPhase !== null &&
      value.dayPhase !== 'night' &&
      value.dayPhase !== 'dawn' &&
      value.dayPhase !== 'day' &&
      value.dayPhase !== 'dusk') ||
    typeof value.clear !== 'boolean'
  ) {
    throw new Error('无效桌面背景。')
  }

  const video = mediaReference(value.video)
  const poster = mediaReference(value.poster)

  if (value.clear === Boolean(video || poster)) {
    throw new Error('无效桌面背景资源。')
  }

  return {
    authSessionId: value.authSessionId,
    video,
    poster,
    layout,
    playId: value.playId,
    visualId: value.visualId as string | null,
    visualVersion: value.visualVersion as number | null,
    presentationEpoch: value.presentationEpoch!,
    expiresAt: value.expiresAt,
    kind: value.kind,
    continuity: value.continuity,
    transition: value.transition,
    inputImageHash: value.inputImageHash as string | null,
    theme: value.theme,
    paused: value.paused,
    backgroundKind: value.backgroundKind,
    phaseMedia: value.phaseMedia,
    dayPhase: value.dayPhase,
    clear: value.clear
  }
}

export function emptyDesktopBackground(accountEpoch: number, revision: number, theme = 'day-clear'): DesktopBackground {
  return {
    accountEpoch,
    revision,
    sourceId: null,
    video: null,
    poster: null,
    layout: DEFAULT_STAGE_LAYOUT,
    playId: null,
    visualId: null,
    visualVersion: null,
    presentationEpoch: 0,
    expiresAt: null,
    kind: 'loop',
    continuity: 'independent',
    transition: 'fade',
    inputImageHash: null,
    theme,
    paused: true,
    backgroundKind: 'scene',
    phaseMedia: false,
    dayPhase: null,
    clear: true
  }
}
