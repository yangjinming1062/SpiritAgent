import { requestResource } from '@/shared/lib/resource-request'
import { notifyError } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'
import { errorMessage, sleep } from '@runtime'

import type { ApiResponse } from '../../../../../shared/api'
import { classifyError } from '../../../../../shared/error-classification'
import { ApiError } from '../../../../../shared/errors'
import { isResourceId } from '../../../../../shared/resource-id'
import { isRejectedConversationRequest, readConversationTurn, submitConversationTurn } from '../chat-requests'

import type { SubmissionBase, SubmissionPeers, TurnRecoveryProjection } from './context'

const RECEIPT_RETRY_DELAYS = [150, 600]
// 服务端结算写盘有独立的 30 秒预算。终态事件通常在第一次检查前到达。
const SETTLEMENT_CHECK_DELAYS = [500, 1500, 5000, 24_000]

/** 未确认提交的恢复与回合事件接纳：断线后先查回执，迟到的旧回合不再改写视图。 */
export function createTurnRecovery(base: SubmissionBase, peers: SubmissionPeers): TurnRecoveryProjection {
  const { $chatSessionId, $chatTurnInFlight, $replacingReplyMessageId, $unconfirmedSubmission } = base.state.stores
  let verifyingRequestId: string | null = null

  async function recoverUnconfirmedSubmission(): Promise<void> {
    if (!base.isCurrent()) {
      return
    }

    const { submission } = base.state
    const generation = submission.submissionGeneration
    const existing = submission.submissionRecovery

    if (existing?.generation === generation) {
      return existing.task
    }

    const pending = $unconfirmedSubmission.get()

    if (!pending) {
      peers.submitPendingBatch()

      return
    }

    if (peers.cancellationRequested(pending.requestId)) {
      return peers.cancellation.request({ sessionId: pending.params.session_id, requestId: pending.requestId })
    }

    if ($chatTurnInFlight.get() && submission.activeRequestId !== pending.requestId) {
      return
    }

    submission.activeRequestId = pending.requestId

    const owns = (): boolean =>
      base.isCurrent() &&
      submission.submissionGeneration === generation &&
      $unconfirmedSubmission.get() === pending &&
      submission.activeRequestId === pending.requestId &&
      !peers.cancellationRequested(pending.requestId)

    const replacedId = pending.params.replace_reply_message_id
    $replacingReplyMessageId.set(isResourceId(replacedId) ? replacedId : null)
    $chatTurnInFlight.set(true)

    const task = (async (): Promise<void> => {
      for (let attempt = 0; owns(); attempt++) {
        let submitting = false

        try {
          let receipt = await readConversationTurn(pending.params.session_id, pending.requestId)

          if (!owns()) {
            return
          }

          if (!receipt) {
            submitting = true
            receipt = await submitConversationTurn(pending.params)
          }

          if (owns()) {
            if (receipt.request_id !== pending.requestId) {
              throw new Error('Turn receipt does not match the pending request')
            }

            peers.acceptPromptSubmission(receipt)
          }

          return
        } catch (error) {
          if (!owns()) {
            return
          }

          if (submitting && isRejectedConversationRequest(error)) {
            peers.applySessionState({
              request_id: pending.requestId,
              status: 'failed',
              running: false,
              error: errorMessage(error, getStrings().chat.sendFailed)
            })

            return
          }

          const delay = RECEIPT_RETRY_DELAYS[attempt]
          const kind = classifyError(error)
          const retryAfter = error instanceof ApiError ? (error.retryAfterMs ?? 0) : 0

          if (
            delay !== undefined &&
            retryAfter <= 2000 &&
            (kind === 'network' ||
              kind === 'server' ||
              (error instanceof ApiError && (error.status === 429 || error.code === 'turn_busy')))
          ) {
            await sleep(Math.max(delay, retryAfter))

            continue
          }

          $chatTurnInFlight.set(false)
          notifyError(error, getStrings().chat.sendFailed)

          return
        }
      }
    })()

    const recovery = { generation, task }
    submission.submissionRecovery = recovery

    try {
      await task
    } finally {
      if (submission.submissionRecovery === recovery) {
        submission.submissionRecovery = null

        if (base.isCurrent() && !$unconfirmedSubmission.get()) {
          peers.submitPendingBatch()
        }
      }
    }
  }

  function confirmTurnSettlement(requestId: string): void {
    const sessionId = $chatSessionId.get()

    if (!sessionId || verifyingRequestId === requestId) {
      return
    }

    const owns = (): boolean =>
      base.isCurrent() && base.state.submission.activeRequestId === requestId && !peers.cancellationRequested(requestId)

    if (!owns()) {
      return
    }

    verifyingRequestId = requestId

    const verify = async (): Promise<void> => {
      let failure: unknown

      for (const delay of SETTLEMENT_CHECK_DELAYS) {
        await sleep(delay)

        if (!owns()) {
          return
        }

        let receipt: ApiResponse<'sessions.get_turn'> | null = null

        try {
          receipt = await readConversationTurn(sessionId, requestId)
        } catch (error) {
          failure = error
        }

        if (!owns()) {
          return
        }

        if (receipt?.request_id === requestId && receipt.status !== 'accepted' && receipt.status !== 'running') {
          peers.applySessionState({ ...receipt, running: false })
          void recoverUnconfirmedSubmission()

          return
        }

        // 持久化结算可能失败；运行时已退出时允许发送下一批，保留已展示的回复或错误。
        try {
          const session: ApiResponse<'sessions.get_session'> = await requestResource('sessions.get_session', {
            path: { session_id: sessionId }
          })

          if (owns() && session.session_id === sessionId && session.info.running === false) {
            peers.applySessionState({ request_id: requestId, running: false })
            void recoverUnconfirmedSubmission()

            return
          }
        } catch (error) {
          failure = error
        }
      }

      if (owns()) {
        notifyError(failure ?? getStrings().chat.connectionInterrupted, getStrings().chat.sendFailed)
      }
    }

    void verify().finally(() => {
      if (verifyingRequestId === requestId) {
        verifyingRequestId = null
      }
    })
  }

  function acceptsTurnEvent(requestId?: string): boolean {
    return (
      !requestId ||
      (!base.settledRequests.has(requestId) &&
        requestId !== base.state.submission.settledRequestId &&
        (!base.state.submission.activeRequestId || base.state.submission.activeRequestId === requestId))
    )
  }

  function isPromptUnconfirmed(requestId: unknown): boolean {
    return typeof requestId === 'string' && $unconfirmedSubmission.get()?.requestId === requestId
  }

  const pauseSubmissionRecovery = (): void => {
    // 旧回执查询失效，待发批次仍可用 HTTP 提交，由会话状态决定是否放行。
    base.state.submission.submissionGeneration++
  }

  return {
    recoverUnconfirmedSubmission,
    confirmTurnSettlement,
    acceptsTurnEvent,
    isPromptUnconfirmed,
    pauseSubmissionRecovery
  }
}
