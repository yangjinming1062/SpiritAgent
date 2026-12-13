import { log } from '@/shared/lib/log'
import { gatewayApi, runnerApi } from '@/shared/platform/desktop'
import { $auth, currentAuthSessionId } from '@/shared/store/auth'
import { $gateway, $gatewayState } from '@/shared/store/gateway'
import { $presentation } from '@/shared/store/presentation'
import { $runnerPhase } from '@/shared/store/runner-status'
import {
  $surfaceCompanion,
  $surfaceOpen,
  $surfaceScreenLocked,
  $surfaceSpriteVisible,
  visualSurface
} from '@/shared/store/surfaces'
import type { DesktopActivity } from '@ipc/contracts'
import { awaitLocalIpc } from '@runtime'

import {
  $effectiveTier,
  $effectiveTierOverride,
  type DisturbanceTier,
  pushEffectiveDisturbanceTier
} from './companion-store'

const POLL_INTERVAL_MS = 30_000

export function startActivityMonitor(): () => void {
  let sessionId = currentAuthSessionId()
  let stopped = false
  let probeGeneration = 0
  let probing = false
  let probeFailed = false
  let available = false
  let category: DesktopActivity['category'] = null
  let fullscreen = false
  let contextRevision = 0
  let deliveredContext: number | undefined
  let lastTier: DisturbanceTier | undefined
  let lastSignal = ''
  let sending: { available: boolean } | undefined
  let queued = false
  let scheduled = false
  let heartbeat = false

  // 同时变化的可见性只上报最终状态。锁屏和静止不等待在途可用回执。
  function schedule(): void {
    if (scheduled || stopped) {
      return
    }

    scheduled = true
    queueMicrotask(() => {
      scheduled = false

      if (!stopped) {
        void report()
      }
    })
  }

  async function report() {
    const identity = sessionId
    const presentation = $presentation.get()

    if (
      !identity ||
      identity !== currentAuthSessionId() ||
      !$gateway.get() ||
      $gatewayState.get() !== 'open' ||
      presentation.revision < 0
    ) {
      return
    }

    const active =
      available &&
      !stopped &&
      $effectiveTier.get() !== 'still' &&
      !$surfaceScreenLocked.get() &&
      !presentation.fullscreen

    const surface = visualSurface()
    const revision = contextRevision
    const key = `${active}:${presentation.effectiveMode}:${surface}:${active ? revision : 0}`

    if (!heartbeat && key === lastSignal) {
      return
    }

    if (sending && (active || !sending.available)) {
      queued = true

      return
    }

    const current = { available: active }
    sending = current
    lastSignal = key
    queued = heartbeat = false
    const changed = active && deliveredContext !== undefined && deliveredContext !== revision

    try {
      await gatewayApi().gatewayPresence({
        authSessionId: identity,
        signal: {
          available: active,
          presentation_mode: presentation.effectiveMode,
          visual_surface: surface,
          ...(changed ? { event: 'context_changed' } : {})
        }
      })

      if (sending === current && active) {
        deliveredContext = revision
      }
    } catch (error) {
      if (sending === current) {
        lastSignal = ''
        log.warn('activity', 'Presence update failed', error)
      }
    } finally {
      if (sending === current) {
        sending = undefined

        if (queued) {
          schedule()
        }
      }
    }
  }

  function syncTier(): void {
    const effective = $effectiveTier.get()

    if (sessionId && effective !== lastTier) {
      lastTier = effective
      pushEffectiveDisturbanceTier(effective)
    }

    schedule()
  }

  async function poll(): Promise<void> {
    if (probing || stopped || !sessionId) {
      return
    }

    if ($runnerPhase.get() !== 'running') {
      available = false
      heartbeat = true
      syncTier()

      return
    }

    probing = true
    const generation = ++probeGeneration

    try {
      const sample = await awaitLocalIpc(runnerApi().runnerActivity(sessionId), 6000)

      if (generation !== probeGeneration) {
        return
      }

      const nextCategory = sample.category ?? category
      const nextFullscreen = sample.fullscreen ?? fullscreen

      if (category !== nextCategory || fullscreen !== nextFullscreen) {
        category = nextCategory
        fullscreen = nextFullscreen
        contextRevision++
      }

      available = sample.available === true
      probeFailed = false
      $effectiveTierOverride.set(fullscreen || category === 'gaming' ? 'still' : null)
    } catch (error) {
      if (generation !== probeGeneration) {
        return
      }

      available = false

      if (!probeFailed) {
        log.warn('activity', 'Local activity probe failed', error)
      }

      probeFailed = true
    } finally {
      if (generation === probeGeneration) {
        probing = false
        heartbeat = true
        syncTier()
      }
    }
  }

  function resetProbe(): void {
    probeGeneration++
    probing = false
    available = false
    void poll()
  }

  function resetSession(): void {
    const identity = currentAuthSessionId()

    if (sessionId === identity) {
      return
    }

    sessionId = identity
    lastSignal = ''
    sending = undefined
    deliveredContext = undefined
    lastTier = undefined
    category = null
    fullscreen = probeFailed = available = false
    $effectiveTierOverride.set(null)
    resetProbe()
  }

  const stop = [
    $auth.listen(resetSession),
    $runnerPhase.listen(resetProbe),
    $effectiveTier.listen(syncTier),
    $gatewayState.listen(state => {
      lastSignal = ''
      sending = undefined

      if (state === 'open') {
        schedule()
      }
    }),
    $presentation.listen(schedule),
    $surfaceCompanion.listen(schedule),
    $surfaceOpen.listen(schedule),
    $surfaceScreenLocked.listen(schedule),
    $surfaceSpriteVisible.listen(schedule)
  ]

  void poll()
  const timer = setInterval(() => void poll(), POLL_INTERVAL_MS)

  return () => {
    stopped = true
    probeGeneration++
    clearInterval(timer)
    stop.forEach(unsubscribe => unsubscribe())
    void report()
    $effectiveTierOverride.set(null)
  }
}
