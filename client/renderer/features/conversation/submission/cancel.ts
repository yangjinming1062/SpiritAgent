import { requestResource } from '@/shared/lib/resource-request'
import { presentationPorts } from '@/shared/presentation-ports'
import { notifyError } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'
import { errorMessage } from '@runtime'

import { ApiError } from '../../../../../shared/errors'
import { createTurnCancellation, type TurnReference } from '../../../../../shared/turn-cancellation'
import { type ConversationSubmission, isRejectedConversationRequest, readConversationTurn } from '../chat-requests'
import { syncSessionHistory } from '../session-history-cache'
import { conversationVoiceSink } from '../voice-link'

import type { SubmissionBase } from './context'

/** 回合取消与回复替换：只处理本窗口拥有的回合，迟到回执按会话与请求身份丢弃。 */
export function createTurnControl(base: SubmissionBase) {
  const {
    $chatSessionId,
    $chatTurnInFlight,
    $stoppingRequestId,
    $replaceableAssistantMessage,
    $replacingReplyMessageId,
    $retryableAssistantMessage,
    $chatMessageBodies,
    $unconfirmedSubmission
  } = base.state.stores

  const cancellation = createTurnCancellation({
    isCurrent: base.isCurrent,
    read: turn => readConversationTurn(turn.sessionId, turn.requestId),
    cancel: turn =>
      requestResource('sessions.cancel_turn', {
        path: { session_id: turn.sessionId, request_id: turn.requestId }
      }),
    onSettled: async (receipt, turn) => {
      if ($stoppingRequestId.get() === turn.requestId) {
        $stoppingRequestId.set(null)
      }

      if (!ownsTurn(turn)) {
        return
      }

      base.actions.mergePersistedUserMessages(receipt.messages, receipt.request_id, receipt.message_ids, false)
      base.actions.applySessionState({ ...receipt, running: false })
      await refreshAfterCancellation(turn)
    },
    onRejected: async (error, turn) => {
      if ($stoppingRequestId.get() === turn.requestId) {
        $stoppingRequestId.set(null)
      }

      if (!ownsTurn(turn)) {
        return
      }

      if (base.actions.isPromptUnconfirmed(turn.requestId)) {
        $unconfirmedSubmission.set(null)
      }

      base.state.submission.activeRequestId = null
      base.state.submission.settledRequestId = turn.requestId
      base.actions.rememberSettled(turn.requestId)
      $chatTurnInFlight.set(false)
      base.messages.api.markAssistantTerminal({ error: errorMessage(error, getStrings().chat.sendFailed) })
      await refreshAfterCancellation(turn)
    },
    onError: error => notifyError(error, getStrings().chat.sendFailed)
  })

  function ownsTurn(turn: TurnReference): boolean {
    return (
      base.isCurrent() &&
      $chatSessionId.get() === turn.sessionId &&
      (!base.state.submission.activeRequestId || base.state.submission.activeRequestId === turn.requestId)
    )
  }

  async function refreshAfterCancellation(turn: TurnReference): Promise<void> {
    try {
      await syncSessionHistory(turn.sessionId)
    } catch (error) {
      if (base.isCurrent()) {
        notifyError(error, getStrings().chat.sendFailed)
      }
    }

    if (base.isCurrent() && $chatSessionId.get() === turn.sessionId) {
      base.actions.submitPendingBatch()
    }
  }

  function cancellationRequested(requestId: string): boolean {
    const sessionId = $chatSessionId.get()

    return Boolean(sessionId && cancellation.requested({ sessionId, requestId }))
  }

  function observeRejectedSubmission(params: ConversationSubmission, error: unknown): void {
    if (error instanceof ApiError && error.status !== null && error.status >= 400 && error.status < 500) {
      cancellation.rejected({ sessionId: params.session_id, requestId: params.request_id }, error)
    }
  }

  function submissionFailed(params: ConversationSubmission, error: unknown): void {
    observeRejectedSubmission(params, error)

    if (
      !base.isCurrent() ||
      !base.actions.isPromptUnconfirmed(params.request_id) ||
      cancellationRequested(params.request_id)
    ) {
      return
    }

    if (isRejectedConversationRequest(error) || (error instanceof ApiError && error.code === 'turn_busy')) {
      base.actions.applySessionState({ request_id: params.request_id, running: false })
      base.actions.submitPendingBatch()
    } else {
      void base.actions.recoverUnconfirmedSubmission(error)
    }
  }

  async function stopActiveTurn(): Promise<void> {
    const sessionId = $chatSessionId.get()

    const requestId = base.state.submission.activeRequestId ?? $unconfirmedSubmission.get()?.request_id

    if (!sessionId || !requestId || !base.isCurrent()) {
      return
    }

    base.actions.cancelPendingFlush()
    $chatTurnInFlight.set(true)
    $stoppingRequestId.set(requestId)
    await cancellation.request({ sessionId, requestId })
  }

  async function resubmit(messageId: string, mode: 'replace' | 'retry'): Promise<void> {
    const sessionId = $chatSessionId.get()
    const replace = mode === 'replace'
    const target = (replace ? $replaceableAssistantMessage : $retryableAssistantMessage).get()
    const body = $chatMessageBodies.read(messageId)
    const source = replace ? target?.backendMessageId : body?.retryMessageId

    if (!base.isCurrent() || !sessionId || target?.id !== messageId || !source) {
      return
    }

    if ($unconfirmedSubmission.get()) {
      return base.actions.recoverUnconfirmedSubmission()
    }

    if (replace) {
      $replacingReplyMessageId.set(source)
    }

    $chatTurnInFlight.set(true)
    conversationVoiceSink().cancel(sessionId)

    const params = base.actions.preparePromptSubmission({
      session_id: sessionId,
      ...(replace ? { replace_reply_message_id: source } : { retry_message_id: source }),
      response_preference: presentationPorts().getResponsePreference()
    })

    try {
      await base.actions.submitPrepared(params)
    } catch (error) {
      // 回合已经接收或被替换时，迟到的 HTTP 错误不改写新回复。
      if (
        base.isCurrent() &&
        $chatSessionId.get() === sessionId &&
        (replace || $chatMessageBodies.read(messageId) === body) &&
        base.actions.isPromptUnconfirmed(params.request_id) &&
        !cancellationRequested(params.request_id)
      ) {
        $chatTurnInFlight.set(false)

        if (replace) {
          $replacingReplyMessageId.set(null)
        }

        notifyError(error, getStrings().chat.sendFailed)
      }

      submissionFailed(params, error)
    }
  }

  return {
    cancellation,
    cancellationRequested,
    observeRejectedSubmission,
    submissionFailed,
    stopActiveTurn,
    replaceAssistantReply: (messageId: string) => resubmit(messageId, 'replace'),
    retryAssistantReply: (messageId: string) => resubmit(messageId, 'retry')
  }
}
