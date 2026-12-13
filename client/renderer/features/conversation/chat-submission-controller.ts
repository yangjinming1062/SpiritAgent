import { computed } from 'nanostores'

import type { SessionMessage } from '@protocol'
import { trimOldest } from '@runtime'

import type { ChatMessageController } from './chat-message-controller'
import type { ConversationState } from './chat-runtime-state'
import { beginConversationInputActivity } from './conversation-input-busy'
import { createTurnControl } from './submission/cancel'
import type { SubmissionBase } from './submission/context'
import { createPromptSubmission } from './submission/prompt'
import { createPendingQueue } from './submission/queue'
import { createTurnRecovery } from './submission/recovery'

export function createChatSubmissionController(
  state: ConversationState,
  messages: ChatMessageController,
  isCurrent: () => boolean,
  onReplyReplaced: (replacedMessageId: string, message: SessionMessage) => void
) {
  const settledRequests = new Set<string>()

  const base: SubmissionBase = {
    state,
    messages,
    isCurrent,
    onReplyReplaced,
    settledRequests,
    // 各模块在命令执行时才能调用其他模块，统一从装配后的同一份命令读取。
    get actions() {
      return actions
    }
  }

  const { cancellation, observeRejectedSubmission, ...control } = createTurnControl(base)

  const commands = {
    ...control,
    ...createPromptSubmission(base),
    ...createPendingQueue(base),
    ...createTurnRecovery(base)
  }

  const actions = {
    ...commands,
    cancellation,
    observeRejectedSubmission,
    rememberSettled(requestId: string) {
      settledRequests.add(requestId)
      trimOldest(settledRequests, 500)
    }
  }

  const { $pendingPromptBatch, $unconfirmedSubmission } = state.stores

  const $unsafeToHandoff = computed(
    [$pendingPromptBatch, $unconfirmedSubmission],
    (pending, unconfirmed) => pending.length > 0 || unconfirmed !== null
  )

  let finishSubmissionActivity: (() => void) | undefined

  const stopSubmissionActivity = $unsafeToHandoff.listen(unsafe => {
    if (unsafe) {
      finishSubmissionActivity ??= beginConversationInputActivity('submitting')
    } else {
      finishSubmissionActivity?.()
      finishSubmissionActivity = undefined
    }
  })

  return {
    activeRequestId: (): string | null => state.submission.activeRequestId,
    hasUnconfirmedSubmission: (): boolean => $unconfirmedSubmission.get() !== null,
    ...commands,
    disposeSubmission: () => {
      commands.cancelPendingFlush()
      cancellation.close()
      stopSubmissionActivity()
      finishSubmissionActivity?.()
      state.stores.$stoppingRequestId.set(null)
    }
  }
}

export type ChatSubmissionController = ReturnType<typeof createChatSubmissionController>
