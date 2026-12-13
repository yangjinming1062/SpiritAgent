import { readableError } from '@/shared/lib/ipc-error'
import { requestResource } from '@/shared/lib/resource-request'
import { dismissNotification, notify, notifyError } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'
import { errorMessage, sleep } from '@runtime'

import type { ApiResponse } from '../../../../../shared/api'
import { classifyError } from '../../../../../shared/error-classification'
import { ApiError } from '../../../../../shared/errors'
import { validSessionInfo } from '../../../../../shared/message-content'
import { isResourceId } from '../../../../../shared/resource-id'
import {
  type ConversationSubmission,
  isRejectedConversationRequest,
  readConversationTurn,
  submitConversationTurn
} from '../chat-requests'

import type { SubmissionBase } from './context'

const MAX_AUTO_RETRY_MS = 2_000
const RECEIPT_RETRY_DELAYS = [150, 600]
// 服务端结算写盘有独立的 30 秒预算。终态事件通常在第一次检查前到达。
const SETTLEMENT_CHECK_DELAYS = [500, 1500, 5000, 24_000]

/** 未确认提交的恢复与回合事件接纳：断线后先查回执，迟到的旧回合不再改写视图。 */
export function createTurnRecovery(base: SubmissionBase) {
  const { $chatSessionId, $chatTurnInFlight, $replacingReplyMessageId, $unconfirmedSubmission } = base.state.stores
  let verifyingRequestId: string | null = null

  let posting: ConversationSubmission | null = null
  let cooldown: { requestId: string; until: number } | undefined
  let issue: string | undefined

  function clearIssue() {
    dismissNotification(issue)
    issue = undefined
  }

  async function submitPrepared(request: ConversationSubmission, retryBusy?: (error: ApiError) => boolean) {
    clearIssue()
    posting = request

    try {
      for (let attempt = 0; ; attempt++) {
        try {
          base.actions.acceptPromptSubmission(await submitConversationTurn(request))

          return
        } catch (error) {
          if (
            attempt >= 3 ||
            !(error instanceof ApiError) ||
            error.code !== 'turn_busy' ||
            error.retryAfterMs ||
            !retryBusy?.(error)
          ) {
            throw error
          }

          await sleep(50 * 2 ** attempt)

          if (!retryBusy(error)) {
            throw error
          }
        }
      }
    } finally {
      if (posting === request) {
        posting = null
      }
    }
  }

  async function recoverUnconfirmedSubmission(failure?: unknown): Promise<void> {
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
      clearIssue()
      base.actions.submitPendingBatch()

      return
    }

    const { request_id: requestId, session_id: sessionId } = pending

    if (base.actions.cancellationRequested(requestId)) {
      return base.actions.cancellation.request({ sessionId, requestId })
    }

    // 初次提交未返回时，查询可能看到短暂的 404，不能据此并发补发。
    if (posting === pending || ($chatTurnInFlight.get() && submission.activeRequestId !== requestId)) {
      return
    }

    const waitForServer = (error: unknown) => {
      if (error instanceof ApiError && error.retryAfterMs) {
        cooldown = { requestId, until: performance.now() + error.retryAfterMs }
      }

      return cooldown?.requestId === requestId ? Math.max(0, Math.ceil(cooldown.until - performance.now())) : 0
    }

    const pause = (error: unknown) => {
      $chatTurnInFlight.set(false)
      const t = getStrings()

      const message = error
        ? readableError(error, t.chat.sendFailed)
        : { message: t.notifications.errors.byKind.rate_limited }

      issue = notify({ kind: 'error', title: t.chat.input.unconfirmed, ...message }, issue)
    }

    const wait = waitForServer(failure)

    if (wait > MAX_AUTO_RETRY_MS) {
      pause(failure)

      return
    }

    clearIssue()
    submission.activeRequestId = requestId

    const owns = (): boolean =>
      base.isCurrent() &&
      submission.submissionGeneration === generation &&
      $unconfirmedSubmission.get() === pending &&
      submission.activeRequestId === requestId &&
      !base.actions.cancellationRequested(requestId)

    const replacedId = pending.replace_reply_message_id
    $replacingReplyMessageId.set(isResourceId(replacedId) ? replacedId : null)
    $chatTurnInFlight.set(true)

    const task = (async (): Promise<void> => {
      if (wait) {
        await sleep(wait)
      }

      for (let attempt = 0; owns(); attempt++) {
        let submitting = false

        try {
          let receipt = await readConversationTurn(sessionId, requestId)

          if (!owns()) {
            return
          }

          if (!receipt) {
            submitting = true
            receipt = await submitConversationTurn(pending)
          }

          if (owns()) {
            base.actions.acceptPromptSubmission(receipt)
          }

          return
        } catch (error) {
          if (!owns()) {
            return
          }

          if (submitting && isRejectedConversationRequest(error)) {
            base.actions.applySessionState({
              request_id: requestId,
              status: 'failed',
              running: false,
              error: errorMessage(error, getStrings().chat.sendFailed)
            })

            return
          }

          const delay = RECEIPT_RETRY_DELAYS[attempt]
          const kind = classifyError(error)
          const retryAfter = waitForServer(error)

          if (
            delay !== undefined &&
            retryAfter <= MAX_AUTO_RETRY_MS &&
            (kind === 'network' ||
              kind === 'server' ||
              (error instanceof ApiError && (error.status === 429 || error.code === 'turn_busy')))
          ) {
            await sleep(Math.max(delay, retryAfter))

            continue
          }

          pause(error)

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
          base.actions.submitPendingBatch()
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
      base.isCurrent() &&
      base.state.submission.activeRequestId === requestId &&
      !base.actions.cancellationRequested(requestId)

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

        if (receipt && receipt.status !== 'accepted' && receipt.status !== 'running') {
          base.actions.applySessionState({ ...receipt, running: false })
          void recoverUnconfirmedSubmission()

          return
        }

        // 持久化结算可能失败；运行时已退出时允许发送下一批，保留已展示的回复或错误。
        try {
          const session: ApiResponse<'sessions.get_session'> = await requestResource('sessions.get_session', {
            path: { session_id: sessionId }
          })

          if (owns() && session?.session_id === sessionId && validSessionInfo(session.info) && !session.info.running) {
            base.actions.applySessionState({ request_id: requestId, running: false })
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
    return typeof requestId === 'string' && $unconfirmedSubmission.get()?.request_id === requestId
  }

  const pauseSubmissionRecovery = (): void => {
    // 旧回执查询失效，待发批次仍可用 HTTP 提交，由会话状态决定是否放行。
    base.state.submission.submissionGeneration++
  }

  return {
    recoverUnconfirmedSubmission,
    submitPrepared,
    confirmTurnSettlement,
    acceptsTurnEvent,
    isPromptUnconfirmed,
    pauseSubmissionRecovery
  }
}
