import { useEffect, useState, useSyncExternalStore } from 'react'

import { RENDERER_TIMINGS } from '@/shared/constants'
import { usePanelActivity } from '@/shared/context/panel-activity'
import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { useLatestRef } from '@/shared/hooks/use-latest-ref'
import { ipcErrorStatus } from '@/shared/lib/ipc-error'

function subscribe(listener: () => void) {
  document.addEventListener('visibilitychange', listener)

  return () => document.removeEventListener('visibilitychange', listener)
}

export function useVisibleSettings() {
  const active = usePanelActivity()
  const visible = useSyncExternalStore(subscribe, () => !document.hidden)

  return active && visible
}

export function validExpiry(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

// 倒计时只决定二维码能否展示。扫码可能已在到期前完成，继续核对原会话直到服务端返回终态。
export function useLoginPoll(
  id: string | undefined,
  expiresAt: string | undefined,
  paused: boolean,
  poll: (current: () => boolean) => Promise<void>,
  onStopped: (cause: unknown) => void,
  failureLimit = 3
) {
  const visible = useVisibleSettings()
  const begin = useAsyncGuard()
  const handlers = useLatestRef({ poll, onStopped })
  const expiry = expiresAt ? Date.parse(expiresAt) : 0
  const [, tick] = useState(0)
  const remaining = Math.max(0, Math.ceil((expiry - Date.now()) / 1000))
  const live = visible && !!id
  const counting = live && remaining > 0

  useEffect(() => {
    if (!counting) {
      return
    }

    const timer = window.setInterval(() => tick(value => value + 1), 1000)

    return () => window.clearInterval(timer)
  }, [counting])

  useEffect(() => {
    if (!live || paused) {
      return
    }

    let stopped = false
    let failed = 0
    let timer: number
    const mounted = begin()
    const current = () => !stopped && mounted() && !document.hidden

    const run = async () => {
      if (!current()) {
        return
      }

      try {
        await handlers.current.poll(current)
        failed = 0
      } catch (error) {
        if (!current()) {
          return
        }

        const status = ipcErrorStatus(error)

        if (++failed >= failureLimit || status === 409 || status === 410) {
          handlers.current.onStopped(error)

          return
        }
      }

      if (current()) {
        timer = window.setTimeout(() => void run(), RENDERER_TIMINGS.accountPollDelayMs)
      }
    }

    timer = window.setTimeout(() => void run(), RENDERER_TIMINGS.accountPollDelayMs)

    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [begin, failureLimit, handlers, id, live, paused])

  return remaining
}
