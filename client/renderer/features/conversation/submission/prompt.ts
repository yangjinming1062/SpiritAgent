import { getStrings } from '@/shared/strings'
import type { PromptSubmissionResult, SessionMessage } from '@protocol'

import type { GatewayEventPayloads } from '../../../../../shared/api.generated'
import { isResourceId } from '../../../../../shared/resource-id'
import { splitUserText } from '../chat-message-rules'
import type { ConversationSubmission } from '../chat-requests'
import type { ChatMessageBody, ChatMessageListItem } from '../chat-runtime-types'
import { nextChatMessageId } from '../conversation-state'

import type { SubmissionBase } from './context'

/** 用户消息落库对齐：把待确认气泡绑定到服务端消息 ID，并合并迟到水合。 */
export function createPromptSubmission(base: SubmissionBase) {
  const {
    $chatSessionId,
    $chatMessageList,
    $chatMessageBodies,
    $chatTurnInFlight,
    $unconfirmedSubmission,
    $stoppingRequestId,
    $lastAssistantStreaming,
    $replacingReplyMessageId
  } = base.state.stores

  const { projectHistory, splitUserBubblesEnabled, reconcilePersistedMessages } = base.messages.internal
  const { finalizeAssistantMessage, markAssistantTerminal } = base.messages.api

  function bindTrailingUserMessageIds(ids: string[], requestId?: string): void {
    if (!requestId || requestId !== base.state.submission.submittedRequestId) {
      return
    }

    // 只绑定本批气泡；拆泡超出消息 ID 数时沿用最后一个 ID，与历史水合一致。
    const validIds = ids.filter(isResourceId)

    if (validIds.length === 0) {
      return
    }

    const next: ChatMessageListItem[] = []
    const updated: Record<string, ChatMessageBody> = {}
    const split = splitUserBubblesEnabled()
    const boundIds = new Set<string>()
    let cursor = 0

    for (const item of $chatMessageList.get()) {
      if (item.backendMessageId || item.role !== 'user' || !base.state.submission.submittedBubbleIds.has(item.id)) {
        next.push(item)

        continue
      }

      const messageId = validIds[Math.min(cursor++, validIds.length - 1)]
      const body = $chatMessageBodies.get()[item.id]
      const segments = split ? splitUserText(body.text) : [body.text]

      for (const [index, text] of (segments.length ? segments : ['']).entries()) {
        const id = index === 0 ? item.id : nextChatMessageId()
        updated[id] = {
          ...body,
          editableText: body.editableText ?? body.text,
          paragraphIndex: split && text ? index : undefined,
          text,
          attachments: index === 0 ? body.attachments : undefined
        }
        boundIds.add(id)
        next.push({ ...item, id, backendMessageId: messageId })
      }
    }

    if (boundIds.size) {
      reconcilePersistedMessages(next, boundIds, updated)
    }
  }

  function preparePromptSubmission(
    params: Omit<ConversationSubmission, 'request_id'>,
    bubbleIds: string[] = []
  ): ConversationSubmission {
    // 仅新提交分配编号，回执查询和重发直接复用同一份请求。
    const requestId = crypto.randomUUID()

    base.state.submission.submittedRequestId = requestId
    base.state.submission.activeRequestId = requestId
    base.state.submission.submittedBubbleIds = new Set(bubbleIds)
    const prepared = { ...params, request_id: requestId }
    $unconfirmedSubmission.set(prepared)

    return prepared
  }

  function mergePersistedUserMessages(
    messages: SessionMessage[],
    requestId?: string,
    ids: string[] = [],
    trackActive = true
  ): void {
    bindTrailingUserMessageIds(ids, requestId)

    if (requestId) {
      if (trackActive && !base.settledRequests.has(requestId) && requestId !== base.state.submission.settledRequestId) {
        base.state.submission.activeRequestId ??= requestId
      }

      if (base.actions.isPromptUnconfirmed(requestId)) {
        $unconfirmedSubmission.set(null)
      }
    }

    if (!messages.length) {
      return
    }

    const original = $chatMessageList.get()
    const seen = new Set(original.map(item => item.backendMessageId))

    const missing = messages.filter(message => {
      if (message.role !== 'user' || !isResourceId(message.id) || seen.has(message.id)) {
        return false
      }

      seen.add(message.id)

      return true
    })

    if (missing.length) {
      const page = projectHistory(missing)
      const pending = original.findIndex(item => item.role === 'user' && item.backendMessageId === undefined)
      const index = pending < 0 ? original.length : pending
      $chatMessageBodies.patchRows(original.slice(0, index).concat(page.items, original.slice(index)), page.bodies)
    }
  }

  function applySessionState(event: Partial<GatewayEventPayloads['session.state']>): void {
    if (event.request_id && event.running === false) {
      base.actions.rememberSettled(event.request_id)

      if ($stoppingRequestId.get() === event.request_id) {
        $stoppingRequestId.set(null)
      }
    }

    if (
      event.request_id &&
      ((base.state.submission.activeRequestId && event.request_id !== base.state.submission.activeRequestId) ||
        (event.running &&
          (event.request_id === base.state.submission.settledRequestId || base.settledRequests.has(event.request_id))))
    ) {
      return
    }

    if (event.status === 'completed' && event.replace_reply_message_id && event.result_message_id) {
      const reply = event.messages?.find(
        message => message.id === event.result_message_id && message.role === 'assistant'
      )

      if (reply) {
        base.onReplyReplaced(event.replace_reply_message_id, reply)
      }
    }

    if (event.running) {
      base.state.submission.activeRequestId = event.request_id ?? base.state.submission.activeRequestId

      if (base.actions.isPromptUnconfirmed(event.request_id)) {
        $unconfirmedSubmission.set(null)
      }

      $chatTurnInFlight.set(true)

      return
    }

    const unfinished = $chatTurnInFlight.get() || $lastAssistantStreaming.get()
    const replacing = $replacingReplyMessageId.get() !== null || Boolean(event.replace_reply_message_id)

    if (unfinished && !replacing && (event.status === 'cancelled' || event.status === 'interrupted')) {
      markAssistantTerminal({ cancelled: true })
    } else if (unfinished && !replacing && event.status === 'failed') {
      markAssistantTerminal({ error: event.error || getStrings().chat.sendFailed })
    } else if (
      $lastAssistantStreaming.get() &&
      !replacing &&
      (event.status === 'silent' || event.status === 'deferred')
    ) {
      finalizeAssistantMessage('')
    }

    const stopped =
      event.request_id && $chatSessionId.get()
        ? base.actions.cancellation.settled({ sessionId: $chatSessionId.get()!, requestId: event.request_id })
        : false

    if (event.request_id === base.state.submission.activeRequestId) {
      base.state.submission.settledRequestId = event.request_id
      base.state.submission.activeRequestId = null
    }

    if (base.actions.isPromptUnconfirmed(event.request_id)) {
      $unconfirmedSubmission.set(null)
    }

    $chatTurnInFlight.set(false)
    $replacingReplyMessageId.set(null)

    if (stopped) {
      base.actions.submitPendingBatch()
    }
  }

  function acceptPromptSubmission(result: PromptSubmissionResult): void {
    const sessionId = $chatSessionId.get()

    if (sessionId) {
      base.actions.cancellation.observe({ sessionId, requestId: result.request_id }, result)
    }

    if (!base.isCurrent() || result.request_id !== base.state.submission.submittedRequestId) {
      return
    }

    if (result.message_ids.length || result.messages.length) {
      mergePersistedUserMessages(
        result.messages,
        result.request_id,
        result.message_ids,
        (result.status === 'accepted' || result.status === 'running') && !base.settledRequests.has(result.request_id)
      )
    }

    if (result.status !== 'accepted' && result.status !== 'running') {
      applySessionState({ ...result, running: false })
    } else if (base.actions.isPromptUnconfirmed(result.request_id)) {
      $unconfirmedSubmission.set(null)
    }
  }

  return {
    bindTrailingUserMessageIds,
    preparePromptSubmission,
    mergePersistedUserMessages,
    applySessionState,
    acceptPromptSubmission
  }
}
