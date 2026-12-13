import { CLIENT_LIMITS } from '@client-shared/constants'
import type { DesktopBackgroundPlayback, DesktopBackgroundTarget } from '@ipc/contracts'
import { retryLocalIpc, trimOldest } from '@runtime'

type Status = DesktopBackgroundPlayback['status']

export function deliverPlayback(send: () => Promise<void>, current: () => boolean): Promise<void> {
  return retryLocalIpc(send, current).catch(error => console.error('Desktop background IPC failed', error))
}

export type ReceiptLog = ReturnType<typeof createReceiptLog>

export function createReceiptLog(
  bridge: { acknowledge: (payload: DesktopBackgroundPlayback) => Promise<void> },
  disposed: () => boolean
) {
  const plays = new Map<string, { status: Status; revision: number; delivery?: Promise<void> }>()
  let epoch = 0
  const terminal = (status?: Status) => status === 'failed' || status === 'completed' || status === 'interrupted'

  function send({ playId, accountEpoch, revision }: DesktopBackgroundTarget, status: Status, error?: string) {
    if (!playId || disposed()) {
      return
    }

    const last = plays.get(playId)

    if (
      last &&
      (last.revision > revision ||
        (last.revision === revision && (terminal(last.status) || last.status === status || status === 'first-frame')))
    ) {
      return
    }

    const payload: DesktopBackgroundPlayback = { playId, accountEpoch, revision, status, error: error?.slice(0, 2000) }
    const owner = epoch

    const deliver = () =>
      deliverPlayback(
        () => bridge.acknowledge(payload),
        () => !disposed() && epoch === owner
      )

    // 同一播放按顺序交付，某段视频的慢回执不会拖住下一段。
    const delivery = last?.delivery ? last.delivery.then(deliver) : deliver()
    plays.delete(playId)
    plays.set(playId, { status, revision, delivery })
    trimOldest(plays, CLIENT_LIMITS.desktopPlaybackHistory)
  }

  return {
    clear() {
      epoch++
      plays.clear()
    },
    has(playId: string, revision: number) {
      const last = plays.get(playId)

      return last?.revision === revision && terminal(last.status)
    },
    send
  }
}
