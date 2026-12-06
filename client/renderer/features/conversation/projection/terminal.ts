import { conversationVoiceSink } from '../voice-link'

import type { AssistantProjection, ProjectionShared, RowWriter, TerminalProjection } from './context'

/** 回合终态：把错误、取消与重试标记落到当前回复，并在没有可写气泡时补一行。 */
export function createTerminalProjection(
  shared: ProjectionShared,
  rows: RowWriter,
  assistant: AssistantProjection
): TerminalProjection {
  const { $chatMessageList, $chatMessageBodies, $lastAssistantStreaming, $chatSessionId } = shared.state.stores

  function markAssistantTerminal({
    error,
    cancelled,
    retryMessageId
  }: {
    error?: string
    cancelled?: boolean
    retryMessageId?: string
  } = {}): void {
    shared.inflight.value = null
    conversationVoiceSink().cancel($chatSessionId.get())

    const list = $chatMessageList.get()

    const existing = shared.state.submission.activeRequestId
      ? list.findLast(item => $chatMessageBodies.get()[item.id]?.requestId === shared.state.submission.activeRequestId)
      : undefined

    const last = assistant.lastAssistantMessage()

    const terminal = {
      ...(shared.state.submission.activeRequestId && { requestId: shared.state.submission.activeRequestId }),
      ...(error !== undefined && { error }),
      ...(cancelled && { cancelled: true }),
      ...(retryMessageId !== undefined && { retryMessageId })
    }

    const existingBody = existing && $chatMessageBodies.read(existing.id)

    if (existing && existingBody && !existingBody.streaming) {
      // 先到的错误帧包含实际原因和重试身份，随后的终态通知可能只有通用说明。
      $chatMessageBodies.setKey(existing.id, {
        ...existingBody,
        ...terminal,
        ...(existingBody.error && retryMessageId === undefined && { error: existingBody.error })
      })

      return
    }

    if (
      last &&
      !last.body.streaming &&
      ((error !== undefined && last.body.error === error && last.body.retryMessageId === retryMessageId) ||
        (cancelled && last.body.cancelled))
    ) {
      return
    }

    if (last?.body.streaming) {
      const { body, item } = last
      $chatMessageBodies.setKey(item.id, {
        ...body,
        text: body.text.trim(),
        streaming: false,
        ...terminal
      })
      $lastAssistantStreaming.set(false)

      return
    }

    rows.appendMessage({ role: 'assistant' }, { text: '', ...terminal, streaming: false, toolName: null })

    $lastAssistantStreaming.set(false)
  }

  const clearReplyState = (): void => {
    shared.mediaUpdates.clear()
    shared.videoQueueUpdates.clear()
    shared.inflight.value = null
  }

  const clearInflightReply = (): void => {
    shared.inflight.value = null
  }

  return { markAssistantTerminal, clearReplyState, clearInflightReply }
}
