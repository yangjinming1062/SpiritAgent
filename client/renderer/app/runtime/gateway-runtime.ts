import {
  conversationRuntimes,
  findConversationRuntime,
  recoverCompanionInbox,
  requestSessionSnapshot,
  silenceInboxPreviews,
  syncSessionHistory
} from '@/features/conversation'
import { hydrateWardrobe } from '@/features/creation/wardrobe'
import { captureAuthScope } from '@/shared/lib/authed-api'
import type { ConnectionState } from '@/shared/lib/gateway-protocol'
import { createGatewayView } from '@/shared/lib/gateway-view'
import { log } from '@/shared/lib/log'
import { gatewayApi } from '@/shared/platform/desktop'
import { $auth } from '@/shared/store/auth'
import { $gateway, reportPrimaryGatewayState, setPrimaryGateway } from '@/shared/store/gateway'
import { notifyError } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'
import type { DesktopGatewaySnapshot } from '@ipc/contracts'

import { handleGatewayEvent } from './gateway-event-router'
import { resumeHostHistory } from './host-history-recovery'

export function startGatewayView(
  authSessionId: string,
  presentationHost = false,
  onState?: (snapshot: DesktopGatewaySnapshot) => void
): (() => void) | undefined {
  const authScope = captureAuthScope()
  const current = $auth.get()

  if (!authScope || current.kind !== 'authenticated' || current.snapshot.sessionId !== authSessionId) {
    return
  }

  const desktop = gatewayApi()
  const gateway = createGatewayView(presentationHost)
  let disposed = false
  let syncGeneration = 0
  let inboxGeneration = 0
  let observedState: ConnectionState | undefined
  let observedSnapshot: DesktopGatewaySnapshot | undefined
  let receivedState = false
  let bootFailureNotified = false
  const isCurrent = (): boolean => !disposed && authScope() && $gateway.get() === gateway

  setPrimaryGateway(gateway)

  const syncInbox = (): void => {
    const generation = ++inboxGeneration
    void recoverCompanionInbox(() => isCurrent() && generation === inboxGeneration && observedState === 'open').catch(
      error => {
        if (isCurrent() && generation === inboxGeneration) {
          log.warn('gateway-boot', 'Companion inbox recovery failed:', error)
        }
      }
    )
  }

  const syncConversations = (replayed = false): void => {
    const generation = ++syncGeneration

    for (const runtime of conversationRuntimes()) {
      const targetId = runtime.$chatSessionId.get()

      if (!targetId || !runtime.isCurrent()) {
        continue
      }

      if (replayed && runtime.$historyHydrated.get()) {
        void runtime.recoverUnconfirmedSubmission()

        continue
      }

      const snapshot = runtime.captureHistorySync()
      void syncSessionHistory({
        sessionId: targetId,
        request: () => requestSessionSnapshot(targetId)
      })
        .then(result => {
          if (!isCurrent() || generation !== syncGeneration || findConversationRuntime(targetId) !== runtime) {
            return
          }

          runtime.applyRemoteSnapshot(result, snapshot)
          void runtime.recoverUnconfirmedSubmission()
        })
        .catch(error => {
          if (isCurrent() && generation === syncGeneration) {
            log.warn('gateway-view', 'Session recovery failed:', error)
          }
        })
    }
  }

  const applyState = (snapshot: DesktopGatewaySnapshot): void => {
    if (
      !isCurrent() ||
      (snapshot.state === observedSnapshot?.state &&
        snapshot.error === observedSnapshot.error &&
        snapshot.hasConnected === observedSnapshot.hasConnected &&
        snapshot.activeToolCount === observedSnapshot.activeToolCount &&
        snapshot.recovery === observedSnapshot.recovery &&
        snapshot.streamId === observedSnapshot.streamId)
    ) {
      return
    }

    const previous = observedSnapshot
    observedSnapshot = snapshot
    const firstState = observedState === undefined
    const stateChanged = snapshot.state !== observedState

    const streamChanged =
      previous?.state === 'open' && snapshot.state === 'open' && previous.streamId !== snapshot.streamId

    observedState = snapshot.state
    reportPrimaryGatewayState(snapshot.state, snapshot.activeToolCount)
    onState?.(snapshot)

    if (
      snapshot.state === 'open' &&
      snapshot.recovery === 'snapshot_required' &&
      (stateChanged || previous?.streamId !== snapshot.streamId || previous?.recovery !== snapshot.recovery)
    ) {
      void hydrateWardrobe({ force: true })
    }

    if (!snapshot.hasConnected && snapshot.error && !bootFailureNotified) {
      bootFailureNotified = true
      notifyError(snapshot.error, getStrings().boot.errors.desktopBootFailed)
    }

    if (presentationHost && (firstState || snapshot.state !== 'open')) {
      silenceInboxPreviews()
    }

    if (!stateChanged && !streamChanged) {
      return
    }

    if (streamChanged || snapshot.state === 'closed' || snapshot.state === 'error') {
      for (const runtime of conversationRuntimes()) {
        runtime.pauseSubmissionRecovery()
      }
    }

    if (snapshot.state === 'open' || firstState) {
      if (snapshot.state === 'open' && presentationHost) {
        syncInbox()
      }

      if (presentationHost) {
        void resumeHostHistory(isCurrent, snapshot.recovery === 'replayed')
      } else {
        syncConversations(snapshot.recovery === 'replayed')
      }
    } else if (snapshot.state === 'closed' || snapshot.state === 'error') {
      syncGeneration++
    }
  }

  const offState = desktop.onGatewayStateChanged(payload => {
    if (payload.authSessionId === authSessionId) {
      receivedState = true
      applyState(payload)
    }
  })

  const offEvent = desktop.onGatewayEvent(payload => {
    if (isCurrent() && payload.authSessionId === authSessionId) {
      handleGatewayEvent(payload.event)
      const event = payload.event

      if (
        presentationHost &&
        observedState === 'open' &&
        (event.type === 'message.deleted' ||
          event.type === 'message.replaced' ||
          event.type === 'session.list_changed' ||
          (event.type === 'command.result' && event.payload.result.status === 'ok' && event.payload.result.hydrate))
      ) {
        syncInbox()
      }
    }
  })

  // 先订阅再读状态，读取期间的事件优先。
  void desktop
    .gatewayGetState(authSessionId)
    .then(state => {
      if (!receivedState) {
        applyState(state)
      }
    })
    .catch(error => {
      if (isCurrent()) {
        log.warn('gateway-view', 'Could not read gateway state:', error)
      }
    })

  return () => {
    disposed = true
    syncGeneration++
    offState()
    offEvent()

    if ($gateway.get() === gateway) {
      setPrimaryGateway(null)
    }
  }
}
