import { requestResource } from '@/shared/lib/resource-request'
import { getStrings } from '@/shared/strings'
import type { PromptSubmissionRequest, PromptSubmissionResult } from '@protocol'

import { ApiError } from '../../../../shared/errors'
import { validHistoryMessages } from '../../../../shared/message-content'
import { isResourceId } from '../../../../shared/resource-id'

export type ConversationSubmission = PromptSubmissionRequest & { session_id: string }

function receiptFor(requestId: string, receipt: PromptSubmissionResult): PromptSubmissionResult {
  if (
    receipt?.request_id !== requestId ||
    !['accepted', 'running', 'completed', 'silent', 'deferred', 'cancelled', 'interrupted', 'failed'].includes(
      receipt.status
    ) ||
    !Array.isArray(receipt.message_ids) ||
    !receipt.message_ids.every(isResourceId) ||
    !validHistoryMessages(receipt.messages) ||
    (receipt.replace_reply_message_id != null && !isResourceId(receipt.replace_reply_message_id)) ||
    (receipt.result_message_id != null && !isResourceId(receipt.result_message_id))
  ) {
    // 状态未知时保留原请求身份，交由回执查询确认。
    throw new Error(getStrings().chat.connectionInterrupted)
  }

  return receipt
}

export async function submitConversationTurn(params: ConversationSubmission): Promise<PromptSubmissionResult> {
  const { session_id, ...body } = params

  return receiptFor(body.request_id, await requestResource('sessions.submit_turn', { path: { session_id }, body }))
}

export function isRejectedConversationRequest(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status !== null &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429 &&
    error.code !== 'turn_busy'
  )
}

export async function readConversationTurn(
  sessionId: string,
  requestId: string
): Promise<PromptSubmissionResult | null> {
  try {
    return receiptFor(
      requestId,
      await requestResource('sessions.get_turn', {
        path: { session_id: sessionId, request_id: requestId }
      })
    )
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) {
      throw error
    }

    return null
  }
}
