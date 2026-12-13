import { apiSucceeded, captureAuthScope } from '@/shared/lib/authed-api'
import { log } from '@/shared/lib/log'
import { authedResource } from '@/shared/lib/resource-request'
import { registerStorageClearHandler } from '@/shared/lib/storage'
import { $gatewayState } from '@/shared/store/gateway'
import { $presentation } from '@/shared/store/presentation'

import { isReactionVisual } from '../../../../../shared/visuals'

import { enqueueInteraction } from './director'

const GROUP_MS = 400
const GESTURE_TTL_MS = 15_000

interface PendingGesture {
  count: number
  at: number
  stageEpoch: number
  isCurrent: () => boolean
}

let pending: PendingGesture | null = null
let timer: ReturnType<typeof setTimeout> | null = null

function resetGesture(): void {
  if (timer !== null) {
    clearTimeout(timer)
    timer = null
  }

  pending = null
}

registerStorageClearHandler(resetGesture)

function eligible(gesture: PendingGesture): boolean {
  const stage = $presentation.get()

  return (
    gesture.isCurrent() &&
    $gatewayState.get() === 'open' &&
    stage.effectiveMode === 'window' &&
    stage.stageEpoch === gesture.stageEpoch &&
    Date.now() - gesture.at < GESTURE_TTL_MS
  )
}

async function dispatchGesture(gesture: PendingGesture): Promise<void> {
  if (!eligible(gesture)) {
    return
  }

  const requestId = crypto.randomUUID()

  const result = await authedResource('companion.react_to_tap', {
    body: {
      request_id: requestId,
      occurred_at: new Date(gesture.at).toISOString(),
      count: gesture.count
    }
  })

  if (!apiSucceeded(result, 'companion-gesture', 'Gesture decision failed') || !eligible(gesture)) {
    return
  }

  const visual = result.value?.visual

  if (isReactionVisual(visual)) {
    enqueueInteraction(visual, requestId, gesture.at)
  } else if (visual !== null) {
    log.warn('companion-gesture', 'Invalid gesture response')
  }
}

/** 合并一次连续手势；换账号或换舞台后丢弃迟到的表现。 */
export function enqueueTap(): void {
  const isCurrent = captureAuthScope()

  if (!isCurrent) {
    return
  }

  const stage = $presentation.get()

  if (pending?.stageEpoch === stage.stageEpoch && pending.isCurrent()) {
    pending.count = Math.min(10, pending.count + 1)
    pending.at = Date.now()
  } else {
    pending = { at: Date.now(), count: 1, isCurrent, stageEpoch: stage.stageEpoch }
  }

  if (timer === null) {
    timer = setTimeout(async () => {
      const tap = pending
      resetGesture()

      if (tap) {
        await dispatchGesture(tap)
      }
    }, GROUP_MS)
  }
}
