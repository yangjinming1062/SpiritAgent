import { setCompanionLifecycle } from '@/features/character'
import { captureAuthScope } from '@/shared/lib/authed-api'
import { log } from '@/shared/lib/log'
import { requestResource } from '@/shared/lib/resource-request'
import { desktopEvents } from '@/shared/platform/desktop'
import { applyAuthBroadcast, expireSession, hydrateAuth } from '@/shared/store/auth'
import { $gatewayState } from '@/shared/store/gateway'
import { notify } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'

import { onboardingProfileDraft } from '../onboarding/profile-draft'
import { validOnboardingState } from '../onboarding/stage'

const RETRY_DELAYS = [250, 1_000, 3_000]

export function createAccountLifecycleRuntime() {
  let disposed = false
  let started = false
  let unresolved = false
  let generation = 0
  let retry: ReturnType<typeof setTimeout> | undefined
  let recoveryReported = false
  const subscriptions: Array<() => void> = []

  async function sync(attempt = 0): Promise<void> {
    clearTimeout(retry)

    if (disposed) {
      return
    }

    const currentGeneration = ++generation
    const authScope = captureAuthScope()
    const isCurrent = (): boolean => !disposed && currentGeneration === generation && Boolean(authScope?.())

    if (!authScope) {
      unresolved = false
      recoveryReported = false
      setCompanionLifecycle('unauthed')

      return
    }

    try {
      const state = await requestResource('onboarding.get_onboarding')

      if (!isCurrent()) {
        return
      }

      if (!validOnboardingState(state)) {
        throw new Error('Onboarding state is missing')
      }

      unresolved = false
      recoveryReported = false

      if (state.complete) {
        onboardingProfileDraft.reset()
      }

      setCompanionLifecycle(state.complete ? 'ready' : 'onboarding')
    } catch (error) {
      if (!isCurrent()) {
        return
      }

      unresolved = true
      log.warn('account-lifecycle', 'onboarding state failed', error)
      const delay = RETRY_DELAYS[attempt]

      if (delay !== undefined) {
        // 网关可能在 HTTP 失败前已经连通，恢复不能只依赖下一次 open 通知。
        retry = setTimeout(() => void sync(attempt + 1), delay)
      } else if (!recoveryReported) {
        recoveryReported = true
        const t = getStrings().boot
        notify({
          kind: 'error',
          message: t.errors.desktopBootFailed,
          action: { label: t.failure.retry, onClick: () => void sync() }
        })
      }
    }
  }

  function start(): void {
    if (started || disposed) {
      return
    }

    started = true
    const events = desktopEvents()
    subscriptions.push(
      $gatewayState.listen(state => {
        if (state === 'open' && unresolved) {
          void sync()
        }
      }),
      events.onAuthChanged(payload => {
        if (disposed) {
          return
        }

        clearTimeout(retry)
        recoveryReported = false
        generation += 1
        void applyAuthBroadcast(payload)
          .catch(error => log.warn('account-lifecycle', 'Authentication state update failed', error))
          .finally(() => void sync())
      }),
      events.onSessionExpired(sessionId => {
        if (!disposed) {
          void expireSession(sessionId).catch(error => log.warn('account-lifecycle', 'Could not expire session', error))
        }
      })
    )
    void hydrateAuth().finally(() => {
      void sync()
    })
  }

  return {
    start,
    dispose: () => {
      disposed = true
      clearTimeout(retry)
      generation += 1
      subscriptions.splice(0).forEach(stop => stop())
    }
  }
}
