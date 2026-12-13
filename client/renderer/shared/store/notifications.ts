import { atom } from 'nanostores'

import { triggerHaptic } from '@/shared/lib/haptics'
import { readableError } from '@/shared/lib/ipc-error'
import { $storageIssue, registerStorageClearHandler } from '@/shared/lib/storage'
import { getStrings } from '@/shared/strings'

export type NotificationKind = 'error' | 'warning' | 'info' | 'success'

interface NotificationAction {
  label: string
  onClick: () => void
}

export interface AppNotification {
  id: string
  kind: NotificationKind
  title?: string
  message: string
  detail?: string
  action?: NotificationAction
}

interface NotificationInput {
  kind?: NotificationKind
  title?: string
  message: string
  detail?: string
  action?: NotificationAction
  durationMs?: number
}

let notificationCounter = 0
const timers = new Map<string, ReturnType<typeof setTimeout>>()

export const $notifications = atom<AppNotification[]>([])

function defaultDuration(kind: NotificationKind): number {
  if (kind === 'error' || kind === 'warning') {
    return 0
  }

  return 5_000
}

export function notify(input: NotificationInput, existingId?: string): string {
  if (existingId && $notifications.get().some(item => item.id === existingId)) {
    return existingId
  }

  const kind = input.kind ?? 'info'

  // 触感在通知创建时触发一次；info 静默，不随渲染或 dismiss 重复触发。
  if (kind !== 'info') {
    triggerHaptic(kind)
  }

  const id = `${Date.now()}-${notificationCounter++}`

  const notification: AppNotification = {
    id,
    kind,
    title: input.title,
    message: input.message,
    detail: input.detail,
    action: input.action
  }

  const next = [notification, ...$notifications.get()]

  if (next.length > 4) {
    const removed = next.pop()

    if (removed) {
      clearTimer(removed.id)
    }
  }

  $notifications.set(next)

  const duration = input.durationMs ?? defaultDuration(kind)

  if (duration > 0) {
    timers.set(
      id,
      window.setTimeout(() => dismissNotification(id), duration)
    )
  }

  return id
}

export function notifyError(error: unknown, fallback: string): string {
  const readable = readableError(error, fallback)

  return notify({
    kind: 'error',
    title: fallback,
    message: readable.message,
    detail: readable.detail
  })
}

function clearTimer(id: string): void {
  window.clearTimeout(timers.get(id))
  timers.delete(id)
}

export function dismissNotification(id: string | undefined): void {
  if (id && $notifications.get().some(item => item.id === id)) {
    clearTimer(id)
    $notifications.set($notifications.get().filter(item => item.id !== id))
  }
}

export function clearNotifications(): void {
  for (const timer of timers.values()) {
    window.clearTimeout(timer)
  }

  timers.clear()
  $notifications.set([])
}

registerStorageClearHandler(clearNotifications)

$storageIssue.subscribe(issue => {
  if (!issue) {
    return
  }

  const message = getStrings().notifications.errors.storage[issue.operation]

  if (!$notifications.get().some(item => item.message === message)) {
    notify({ kind: 'warning', message })
  }
})
