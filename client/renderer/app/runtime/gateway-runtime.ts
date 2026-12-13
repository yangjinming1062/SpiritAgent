import { conversationRuntimes, recoverCompanionInbox, silenceInboxPreviews } from '@/features/conversation'
import { hydrateWardrobe } from '@/features/creation/wardrobe'
import { captureAuthScope, refreshOnSignal } from '@/shared/lib/authed-api'
import { log } from '@/shared/lib/log'
import { gatewayApi } from '@/shared/platform/desktop'
import { $auth } from '@/shared/store/auth'
import {
  $gateway,
  reportPrimaryGatewayState,
  setPrimaryGateway,
  type SpiritAgentGatewayLike
} from '@/shared/store/gateway'
import { dismissNotification, notify, notifyError } from '@/shared/store/notifications'
import { watchWindowState } from '@/shared/store/window-state'
import { getStrings } from '@/shared/strings'
import { type DesktopGatewaySnapshot, sameGatewaySnapshot } from '@ipc/contracts'

import { handleGatewayEvent } from './gateway-event-router'
import { recoverHistory } from './history-recovery'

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

  const gateway: SpiritAgentGatewayLike = {
    isPresentationHost: presentationHost,
    receiveSnapshot: payload => {
      if (isCurrent()) {
        handleGatewayEvent({
          type: 'session.snapshot',
          session_id: payload.session_id,
          payload,
          stream_id: payload.stream_id ?? undefined
        })
      }
    }
  }

  let disposed = false
  let stopHistory: (() => void) | undefined
  let observedSnapshot: DesktopGatewaySnapshot | undefined
  let bootFailure: string | undefined
  let inboxFailure: string | undefined
  const isCurrent = (): boolean => !disposed && authScope() && $gateway.get() === gateway

  setPrimaryGateway(gateway)

  const syncInbox = refreshOnSignal(async latest => {
    const live = () => isCurrent() && observedSnapshot?.state === 'open' && latest()

    if (!live()) {
      return false
    }

    try {
      await recoverCompanionInbox(live)

      if (live()) {
        dismissNotification(inboxFailure)
        inboxFailure = undefined
      }

      return true
    } catch (error) {
      if (live()) {
        log.warn('gateway-boot', 'Companion inbox recovery failed', error)
        const t = getStrings()
        inboxFailure = notify(
          {
            kind: 'warning',
            message: t.chat.nav.inboxFailed,
            action: {
              label: t.common.retry,
              onClick: () => {
                if (isCurrent()) {
                  void syncInbox()
                }
              }
            }
          },
          inboxFailure
        )
      }

      return false
    }
  })

  const applyState = (snapshot: DesktopGatewaySnapshot): void => {
    if (
      !snapshot ||
      typeof snapshot.hasActiveTools !== 'boolean' ||
      typeof snapshot.hasConnected !== 'boolean' ||
      (snapshot.error !== null && typeof snapshot.error !== 'string') ||
      (snapshot.streamId !== null && (typeof snapshot.streamId !== 'string' || !snapshot.streamId)) ||
      ![null, 'snapshot_required', 'replayed'].includes(snapshot.recovery) ||
      !['closed', 'connecting', 'error', 'idle', 'open'].includes(snapshot.state)
    ) {
      throw new Error('Invalid gateway status')
    }

    if (sameGatewaySnapshot(observedSnapshot, snapshot)) {
      return
    }

    const previous = observedSnapshot
    observedSnapshot = snapshot
    const firstState = previous === undefined
    const stateChanged = snapshot.state !== previous?.state

    const streamChanged =
      previous?.state === 'open' && snapshot.state === 'open' && previous.streamId !== snapshot.streamId

    reportPrimaryGatewayState(snapshot.state, snapshot.hasActiveTools)
    onState?.(snapshot)

    if (
      snapshot.state === 'open' &&
      snapshot.recovery === 'snapshot_required' &&
      (stateChanged || previous?.streamId !== snapshot.streamId || previous?.recovery !== snapshot.recovery)
    ) {
      void hydrateWardrobe()
    }

    if (snapshot.hasConnected && bootFailure) {
      dismissNotification(bootFailure)
      bootFailure = undefined
    } else if (!snapshot.hasConnected && snapshot.error && !bootFailure) {
      bootFailure = notifyError(snapshot.error, getStrings().boot.errors.desktopBootFailed)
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
        void syncInbox()
      }

      stopHistory?.()
      stopHistory = recoverHistory(
        presentationHost,
        snapshot.recovery === 'replayed' ? snapshot.streamId : null,
        isCurrent
      )
    } else if (snapshot.state === 'closed' || snapshot.state === 'error') {
      stopHistory?.()
      stopHistory = undefined
    }
  }

  const offEvent = desktop.onGatewayEvent(payload => {
    if (isCurrent() && payload.authSessionId === authSessionId) {
      handleGatewayEvent(payload.event)
      const event = payload.event

      if (
        presentationHost &&
        observedSnapshot?.state === 'open' &&
        (event.type === 'message.deleted' ||
          event.type === 'message.replaced' ||
          event.type === 'session.list_changed' ||
          (event.type === 'command.result' && event.payload.result.status === 'ok' && event.payload.result.hydrate))
      ) {
        void syncInbox()
      }
    }
  })

  const offState = watchWindowState<DesktopGatewaySnapshot>(
    {
      current: isCurrent,
      getState: () => desktop.gatewayGetState(authSessionId),
      onChanged: receive =>
        desktop.onGatewayStateChanged(payload => {
          if (payload?.authSessionId === authSessionId) {
            receive(payload)
          }
        })
    },
    applyState,
    () => getStrings().boot.errors.desktopBootFailed
  )

  return () => {
    disposed = true
    stopHistory?.()
    offState()
    offEvent()
    dismissNotification(bootFailure)
    dismissNotification(inboxFailure)

    if ($gateway.get() === gateway) {
      setPrimaryGateway(null)
    }
  }
}
