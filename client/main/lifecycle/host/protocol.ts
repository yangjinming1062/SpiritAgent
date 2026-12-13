import { isRecord } from '../../../../shared/is-record'
import type { RunningApplicationWindow } from '../../shared/desktop-applications'
import type { DesktopHostOperations, DesktopHostWindow } from '../../shared/desktop-host'
import { sameBounds } from '../../shared/utils'

export const MAX_HOST_CONTROL_BYTES = 65_536
export const MAX_HOST_SNAPSHOT_BYTES = 2 * 1024 * 1024

export function encodeHostCommand(body: Record<string, unknown>, id: number, deadlineMs: number): string | null {
  const line = `${JSON.stringify({ id, deadline_ms: deadlineMs, body })}\n`

  return Buffer.byteLength(line) <= MAX_HOST_CONTROL_BYTES ? line : null
}

export type HostCommand = { command: string } & Record<string, unknown>

export interface PendingRequest {
  command: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export type ExternalFocusAuthorizationStatus = 'accepted' | 'deferred' | 'stale' | 'completed'

export function isHostIdentity(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 256
}

export function isApplicationTarget(target: unknown): target is string {
  return typeof target === 'string' && target.length > 0 && target.length <= 32_768 && !target.includes('\0')
}

function isRunningWindow(raw: unknown): raw is RunningApplicationWindow {
  if (!isRecord(raw)) {
    return false
  }

  return (
    isHostIdentity(raw.id) &&
    typeof raw.appId === 'string' &&
    raw.appId.length > 0 &&
    (raw.target === null || typeof raw.target === 'string') &&
    typeof raw.name === 'string' &&
    typeof raw.title === 'string' &&
    typeof raw.minimized === 'boolean' &&
    typeof raw.onDesktopDisplay === 'boolean' &&
    Number.isSafeInteger(raw.lastActive) &&
    typeof raw.lastActive === 'number' &&
    raw.lastActive >= 0
  )
}

export function assertApplicationWindows(windows: unknown): asserts windows is RunningApplicationWindow[] {
  if (!Array.isArray(windows)) {
    throw new Error('Invalid application list')
  }

  const ids = new Set<string>()

  for (const window of windows as unknown[]) {
    if (!isRunningWindow(window) || ids.has(window.id)) {
      throw new Error('Desktop helper returned an invalid or duplicate application window')
    }

    ids.add(window.id)
  }
}

export function parseExternalActivation(value: unknown): string {
  const activationId = isRecord(value) ? value.activation_id : undefined

  if (!isHostIdentity(activationId)) {
    throw new Error('Desktop helper returned an invalid external activation identity')
  }

  return activationId
}

export function parseExternalFocusAuthorization(value: unknown): ExternalFocusAuthorizationStatus {
  if (!isRecord(value)) {
    throw new Error('Desktop helper returned an invalid foreground authorization status')
  }

  const { status } = value

  if (status !== 'accepted' && status !== 'deferred' && status !== 'stale' && status !== 'completed') {
    throw new Error('Desktop helper returned an invalid foreground authorization status')
  }

  return status
}

export function parseMessage(line: string): Record<string, unknown> {
  const value: unknown = JSON.parse(line)

  if (!isRecord(value)) {
    throw new Error('Desktop helper returned an invalid message')
  }

  return value
}

export function encodeHandle(buffer: Buffer): string {
  if (!Buffer.isBuffer(buffer) || (buffer.length !== 4 && buffer.length !== 8)) {
    throw new Error('Desktop native window handle has an unsupported size')
  }

  const handle = buffer.length === 8 ? buffer.readBigUInt64LE() : BigInt(buffer.readUInt32LE())

  if (handle === 0n) {
    throw new Error('Desktop native window handle is invalid')
  }

  return handle.toString(16)
}

export function desktopSurfaces({ parentPid, windows, workArea }: Parameters<DesktopHostOperations['start']>[0]) {
  if (parentPid !== process.pid || windows.length !== 2 || !isPhysicalRect(workArea)) {
    throw new Error('桌面窗口状态无效。')
  }

  const background = windows.find(win => win.role === 'background')
  const overlay = windows.find(win => win.role === 'overlay')

  if (
    !background ||
    !overlay ||
    !isPhysicalRect(background.bounds) ||
    !sameBounds(background.bounds, overlay.bounds) ||
    encodeHandle(background.handle) === encodeHandle(overlay.handle)
  ) {
    throw new Error('桌面模式需要同一显示器上的背景与交互窗口。')
  }

  return { background, overlay }
}

export function isPhysicalRect(value: unknown): value is DesktopHostWindow['bounds'] {
  if (!isRecord(value)) {
    return false
  }

  return (
    ['x', 'y', 'width', 'height'].every(key => Number.isSafeInteger(value[key])) &&
    Number(value.width) > 0 &&
    Number(value.height) > 0 &&
    Number(value.width) <= 65_536 &&
    Number(value.height) <= 65_536 &&
    Math.abs(Number(value.x)) <= 1_000_000 &&
    Math.abs(Number(value.y)) <= 1_000_000
  )
}
