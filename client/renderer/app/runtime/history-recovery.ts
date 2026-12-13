import {
  $chatSessionId,
  $companionSessionId,
  type ConversationRuntime,
  conversationRuntimes,
  ensureCompanionSession,
  findConversationRuntime,
  refreshConversation
} from '@/features/conversation'
import { log } from '@/shared/lib/log'
import { $gatewayState } from '@/shared/store/gateway'
import { dismissNotification, notify } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'

export function recoverHistory(host: boolean, replayedStream: string | null, live: () => boolean) {
  let stopped = false
  let issue: string | undefined
  const current = () => !stopped && live()

  function offerRetry(retry: () => Promise<void>) {
    if (!current() || $gatewayState.get() !== 'open') {
      return
    }

    const t = getStrings()
    issue = notify(
      {
        kind: 'error',
        message: t.chat.nav.loadFailed,
        action: {
          label: t.common.retry,
          onClick: () => {
            if (current()) {
              void retry()
            }
          }
        }
      },
      issue
    )
  }

  // 磁盘快照没有流的水位，首次同步不能跳过。
  function replayed(runtime: ConversationRuntime | undefined) {
    if (!replayedStream || !runtime?.hasHistoryBaseline(replayedStream)) {
      return false
    }

    void runtime.recoverUnconfirmedSubmission()

    return true
  }

  async function restoreCompanion() {
    if (!(await ensureCompanionSession())) {
      offerRetry(restoreCompanion)
    }
  }

  async function restore(runtime: ConversationRuntime): Promise<void> {
    const id = runtime.$chatSessionId.get()
    const active = () => current() && runtime.isCurrent()

    if (!id || !active() || replayed(runtime)) {
      return
    }

    try {
      await refreshConversation(runtime, id, active, id === $chatSessionId.get())
    } catch (error) {
      if (!active()) {
        return
      }

      log.warn('gateway-view', 'Session recovery failed', error)

      if (id === $chatSessionId.get()) {
        offerRetry(() => restore(runtime))
      }
    }
  }

  if (host) {
    const id = $companionSessionId.get()

    if (current() && (!id || !replayed(findConversationRuntime(id)))) {
      void restoreCompanion()
    }
  } else {
    for (const runtime of conversationRuntimes()) {
      void restore(runtime)
    }
  }

  return () => {
    stopped = true
    dismissNotification(issue)
  }
}
