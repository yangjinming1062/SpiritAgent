import type { SnapshotCoveredEvent } from '@/shared/lib/gateway-protocol'
import { getStrings } from '@/shared/strings'
import type { ActiveTurnSnapshot, MessageQuote, SessionMessage, SessionRuntimeInfo, SessionSnapshot } from '@protocol'

import { compareResourceIds, isResourceId } from '../../../../shared/resource-id'

import {
  historyRowMessageId,
  mergeLiveHistoryRows,
  preserveLiveHistoryRows,
  projectSessionMessages
} from './chat-history-projection'
import type { ChatMessageController } from './chat-message-controller'
import type { ConversationState } from './chat-runtime-state'
import type { ConversationHistorySync } from './chat-runtime-types'
import type { ChatSubmissionController } from './chat-submission-controller'
import { nextChatMessageId } from './conversation-state'
import { activeVoiceMessageId, conversationVoiceSink } from './voice-link'

export function createChatHistoryController(
  state: ConversationState,
  messages: ChatMessageController,
  submission: ChatSubmissionController,
  isCurrent: () => boolean
) {
  const {
    $chatMessageList,
    $chatMessageBodies,
    $chatSessionId,
    $lastAssistantStreaming,
    $chatTurnInFlight,
    $replacingReplyMessageId,
    $turnHadBubbleBreak,
    $pendingPromptBatch,
    $unconfirmedSubmission,
    $chatSessionPresetId,
    $historyHydrated,
    $runtimeRevision,
    $sessionCacheUsage,
    $sessionContextUsage,
    hydrateSessionInfo,
    resetSessionContextUsage
  } = state.stores

  const {
    forgetDeletedVoiceMessages,
    markAssistantTerminal,
    beginAssistantMessage,
    appendAssistantDelta,
    appendAssistantReasoningDelta,
    finalizeAssistantMessage,
    appendCompanionBubble,
    setAssistantTool
  } = messages.api

  const { companionBubbleBody, splitUserBubblesEnabled, clearReplyState, clearInflightReply } = messages.internal
  const { bindTrailingUserMessageIds, mergePersistedUserMessages } = submission

  let lastSnapshotReadId = 0
  let lastSnapshotMessageId: string | undefined

  let snapshotVoiceTurns: {
    activeRequestId: string | null
    lastSubmission: Pick<NonNullable<SessionSnapshot['last_submission']>, 'request_id' | 'status'> | null
  } | null = null

  function replaceAssistantReplyMessage(replacedMessageId: string, message: SessionMessage): void {
    if (!isCurrent() || !isResourceId(message.id)) {
      return
    }

    const original = $chatMessageList.get()
    const bodies = $chatMessageBodies.get()
    const replacedIndex = original.findIndex(item => item.backendMessageId === replacedMessageId)

    if (
      replacedIndex < 0 &&
      original.some(
        item => item.backendMessageId !== undefined && compareResourceIds(item.backendMessageId, message.id) >= 0
      )
    ) {
      return
    }

    const keep = original.filter(
      item => item.backendMessageId !== replacedMessageId && item.backendMessageId !== message.id
    )

    const projected = projectSessionMessages([message], {
      splitUserBubbles: splitUserBubblesEnabled(),
      nextMessageId: nextChatMessageId,
      projectBubble: companionBubbleBody
    })

    const pendingIndex = keep.findIndex(item => item.role === 'user' && item.backendMessageId === undefined)

    const index =
      replacedIndex < 0
        ? pendingIndex < 0
          ? keep.length
          : pendingIndex
        : original.slice(0, replacedIndex).filter(item => item.backendMessageId !== message.id).length

    const activeVoice = activeVoiceMessageId()

    if (original.some(item => item.backendMessageId === replacedMessageId && item.id === activeVoice)) {
      conversationVoiceSink().cancel($chatSessionId.get())
    }

    state.historyReplacementRevision++

    if ($replacingReplyMessageId.get() === replacedMessageId) {
      clearInflightReply()
      $replacingReplyMessageId.set(null)
      $lastAssistantStreaming.set(false)
    }

    $chatMessageBodies.set({ ...Object.fromEntries(keep.map(item => [item.id, bodies[item.id]])), ...projected.bodies })
    $chatMessageList.set([...keep.slice(0, index), ...projected.items, ...keep.slice(index)])
  }

  // 用从后端加载的会话替换面板的聊天记录；其他窗口可能正在连发或等待提交确认，历史修订不能删掉未落库的输入。
  function hydrateEditedChatMessages(messages: SessionMessage[], info?: SessionRuntimeInfo): void {
    forgetDeletedVoiceMessages(messages)
    state.historyEditRevision++
    state.stores.$olderCursor.set(null)
    const pendingIds = new Set($pendingPromptBatch.get().map(item => item.messageId))

    const pendingRows = $chatMessageList
      .get()
      .filter(
        item =>
          pendingIds.has(item.id) ||
          (state.submission.submittedBubbleIds.has(item.id) && item.backendMessageId === undefined)
      )

    const previousBodies = $chatMessageBodies.get()

    $chatTurnInFlight.set(true)
    hydrateChatMessages(messages, info)

    for (const item of pendingRows) {
      $chatMessageBodies.setKey(item.id, previousBodies[item.id])
    }

    $chatMessageList.set([...$chatMessageList.get(), ...pendingRows])
  }

  function hydrateChatMessages(messages: SessionMessage[], info?: SessionRuntimeInfo): void {
    state.historyReplacementRevision++
    lastSnapshotMessageId = undefined
    replaceChatMessages(messages, info)
  }

  function mergeHistoryPage(incoming: SessionMessage[]): void {
    const list = $chatMessageList.get()
    const seen = new Map<string, string | undefined>()

    for (const row of list) {
      if (row.backendMessageId) {
        seen.set(row.backendMessageId, row.inboxPosition)
      }

      for (const id of row.reasoningMessageIds ?? []) {
        seen.set(id, undefined)
      }
    }

    const page = projectHistory(
      incoming.filter(message => {
        const current = seen.get(message.id)

        return (
          !seen.has(message.id) ||
          (message.inbox_position && (!current || compareResourceIds(message.inbox_position, current) > 0))
        )
      })
    )

    if (!page.items.length) {
      return
    }

    const replaceIds = new Set(page.items.map(row => row.backendMessageId).filter(isResourceId))
    const next = list.filter(row => !row.backendMessageId || !replaceIds.has(row.backendMessageId))

    for (const item of page.items) {
      const itemId = historyRowMessageId(item)

      const index = next.findIndex(row => {
        const rowId = historyRowMessageId(row)

        return !rowId || (itemId && compareResourceIds(rowId, itemId) > 0)
      })

      next.splice(index < 0 ? next.length : index, 0, item)
    }

    const bodies = { ...$chatMessageBodies.get(), ...page.bodies }

    for (const row of list) {
      if (row.backendMessageId && replaceIds.has(row.backendMessageId)) {
        delete bodies[row.id]
      }
    }

    $chatMessageBodies.set(bodies)
    $chatMessageList.set(next)
  }

  function setReplyQuote(id: string, quote?: MessageQuote | null): void {
    if (!quote) {
      return
    }

    for (const row of $chatMessageList.get()) {
      if (row.backendMessageId === id) {
        $chatMessageBodies.setKey(row.id, { ...$chatMessageBodies.get()[row.id], replyTo: quote })
      }
    }
  }

  type HistoryProjection = ReturnType<typeof projectSessionMessages>

  /** 历史投影：不落库，由调用方决定合并活行后一次性写入。 */
  function projectHistory(messages: SessionMessage[]): HistoryProjection {
    return projectSessionMessages(messages, {
      splitUserBubbles: splitUserBubblesEnabled(),
      nextMessageId: nextChatMessageId,
      projectBubble: companionBubbleBody
    })
  }

  /** 投影结果一次性落库：消息列表、气泡体、上下文用量与水合标记。 */
  function commitHistory(projection: HistoryProjection, info?: SessionRuntimeInfo): void {
    $chatMessageBodies.set(projection.bodies)
    $chatMessageList.set(projection.items)
    $lastAssistantStreaming.set(false)

    // 估算 Token 占用（~3 字符/Token）；分项清零避免切换会话残留，无 info 的本会话重水合沿用当前上下文上限。
    const approxTokens = Math.round(projection.totalChars / 3)
    const contextLimit = info ? info.context_window || 0 : $sessionContextUsage.get().contextLimit
    resetSessionContextUsage(contextLimit, approxTokens)
    $historyHydrated.set(true)
  }

  function replaceChatMessages(messages: SessionMessage[], info?: SessionRuntimeInfo, cancelVoice = true): void {
    if (cancelVoice) {
      conversationVoiceSink().cancel($chatSessionId.get())
    }

    if (info) {
      hydrateSessionInfo(info)
    }

    commitHistory(projectHistory(messages), info)
  }

  function applyRemoteSnapshot(snapshot: SessionSnapshot, historySync?: ConversationHistorySync): boolean {
    if (
      !isCurrent() ||
      !Array.isArray(snapshot.messages) ||
      !snapshot.info ||
      !Number.isSafeInteger(snapshot.history_revision)
    ) {
      return false
    }

    if (snapshot.snapshot_read_id !== undefined && snapshot.snapshot_read_id <= lastSnapshotReadId) {
      return true
    }

    if (historySync && historySync.historyRevision !== state.historyReplacementRevision) {
      return false
    }

    const replaced = snapshot.history_revision !== state.serverHistoryRevision

    if (replaced) {
      hydrateEditedChatMessages(snapshot.messages, snapshot.info)
    } else if (
      !hydrateSyncedChatMessages(
        snapshot.messages,
        snapshot.info,
        historySync ?? captureHistorySync(),
        snapshot.truncated === true
      )
    ) {
      return false
    }

    // 引用跳转可加载孤立的旧页；只有原快照的尾消息还在新窗口中，手动翻页的游标才仍然连续。
    if (replaced || !snapshot.truncated || !snapshot.messages.some(message => message.id === lastSnapshotMessageId)) {
      state.stores.$olderCursor.set(snapshot.next_cursor ?? null)
    }

    lastSnapshotMessageId = snapshot.messages.at(-1)?.id

    restoreActiveTurn(snapshot.active_turn, snapshot.info.running)
    state.serverHistoryRevision = snapshot.history_revision
    const last = snapshot.last_submission

    if (last && !['accepted', 'running'].includes(last.status)) {
      state.submission.settledRequestId = last.request_id
    }

    if (
      !$chatTurnInFlight.get() &&
      last &&
      !last.replace_reply_message_id &&
      ['failed', 'cancelled', 'interrupted'].includes(last.status)
    ) {
      const latestUser = $chatMessageList
        .get()
        .findLast(item => item.role === 'user' && item.backendMessageId !== undefined)

      if (latestUser?.backendMessageId && last.message_ids.includes(latestUser.backendMessageId)) {
        bindTrailingUserMessageIds(last.message_ids, last.request_id)

        if (submission.isPromptUnconfirmed(last.request_id)) {
          $unconfirmedSubmission.set(null)
        }

        state.submission.activeRequestId = last.request_id
        markAssistantTerminal(
          last.status === 'cancelled'
            ? { cancelled: true }
            : {
                error: last.error || getStrings().chat.connectionInterrupted,
                retryMessageId: last.retry_message_id ?? undefined
              }
        )
        state.submission.activeRequestId = null
      }
    }

    snapshotVoiceTurns =
      snapshot.snapshot_read_id !== undefined
        ? {
            activeRequestId: snapshot.active_turn?.request_id ?? null,
            lastSubmission: last && { request_id: last.request_id, status: last.status }
          }
        : null
    lastSnapshotReadId = snapshot.snapshot_read_id ?? lastSnapshotReadId

    return true
  }

  function acceptsCoveredVoice(requestId: string | null, { readId, turnStatus }: SnapshotCoveredEvent): boolean {
    if (
      !requestId ||
      readId !== lastSnapshotReadId ||
      !snapshotVoiceTurns ||
      submission.cancellationRequested(requestId)
    ) {
      return false
    }

    const { activeRequestId, lastSubmission } = snapshotVoiceTurns
    const status = lastSubmission?.request_id === requestId ? lastSubmission.status : null

    if (status && status !== 'accepted' && status !== 'running') {
      return status === 'completed'
    }

    if (turnStatus !== undefined) {
      return turnStatus === 'completed'
    }

    return activeRequestId === requestId && submission.acceptsTurnEvent(requestId)
  }

  function restoreActiveTurn(snapshot: ActiveTurnSnapshot | null, running: boolean): void {
    if (!isCurrent()) {
      return
    }

    const bodies = $chatMessageBodies.get()
    const previousRequestId = state.submission.activeRequestId
    const restoredRequestId = snapshot?.request_id ?? $unconfirmedSubmission.get()?.requestId ?? null

    if (restoredRequestId !== previousRequestId && $unconfirmedSubmission.get()) {
      submission.pauseSubmissionRecovery()
    }

    const keep = $chatMessageList.get().filter(item => {
      const body = bodies[item.id]

      return !(
        item.role === 'assistant' &&
        item.backendMessageId === undefined &&
        (body?.streaming ||
          body?.error === getStrings().chat.connectionInterrupted ||
          (body?.requestId && (body.requestId === previousRequestId || body.requestId === snapshot?.request_id)))
      )
    })

    $chatMessageList.set(keep)
    $chatMessageBodies.set(Object.fromEntries(keep.map(item => [item.id, bodies[item.id]])))
    $lastAssistantStreaming.set(false)
    clearInflightReply()
    state.submission.activeRequestId = restoredRequestId
    $chatTurnInFlight.set(snapshot?.running ?? running)
    $replacingReplyMessageId.set(snapshot?.replace_reply_message_id ?? null)

    if (!snapshot) {
      return
    }

    if (snapshot.replace_reply_message_id) {
      return
    }

    mergePersistedUserMessages(snapshot.messages, snapshot.request_id, snapshot.message_ids)
    const assistantMessageId = snapshot.assistant_message_id

    if (isResourceId(assistantMessageId)) {
      snapshot.bubbles.forEach((bubble, index) => appendCompanionBubble(assistantMessageId, index, bubble))
      setReplyQuote(assistantMessageId, snapshot.reply_to)
    } else {
      for (const bubble of snapshot.bubbles) {
        if (bubble.type === 'text') {
          beginAssistantMessage()
          appendAssistantDelta(bubble.text)
          finalizeAssistantMessage()
        }
      }
    }

    $turnHadBubbleBreak.set(snapshot.bubbles.length > 0)

    if (snapshot.text || snapshot.reasoning || snapshot.tools.length) {
      beginAssistantMessage()

      if (snapshot.text) {
        appendAssistantDelta(snapshot.text)
      }

      if (snapshot.reasoning) {
        appendAssistantReasoningDelta(snapshot.reasoning)
      }

      for (const tool of snapshot.tools) {
        if (tool.name) {
          setAssistantTool(tool.name)
        }
      }

      if (!snapshot.tools.some(tool => tool.status === 'running')) {
        setAssistantTool(null)
      }
    }
  }

  // 重置消息列表与 bodies，不触碰 $chatSessionId 与 pending batch。
  function resetChatMessages(): void {
    state.historyReplacementRevision++
    snapshotVoiceTurns = null
    $sessionCacheUsage.set(null)
    clearReplyState()
    conversationVoiceSink().cancel($chatSessionId.get())
    $chatMessageList.set([])
    $chatMessageBodies.set({})
    state.stores.$olderCursor.set(undefined)
    lastSnapshotMessageId = undefined
    $chatSessionPresetId.set(null)
    $lastAssistantStreaming.set(false)
    $chatTurnInFlight.set(false)
    $replacingReplyMessageId.set(null)
    $turnHadBubbleBreak.set(false)
  }

  const historyRevision = (): number => state.historyReplacementRevision

  const captureHistorySync = (): ConversationHistorySync => ({
    revision: $runtimeRevision.get(),
    historyRevision: historyRevision(),
    messages: $chatMessageList.get(),
    bodies: $chatMessageBodies.snapshot()
  })

  const hydrateSyncedChatMessages = (
    messages: SessionMessage[],
    info?: SessionRuntimeInfo,
    snapshot?: ConversationHistorySync,
    truncated = false
  ): boolean => {
    // 编辑、撤回及清空的全量结果有独立权威，较早发起的同步不能恢复其已删除行。
    if (!isCurrent() || state.historyReplacementRevision !== (snapshot?.historyRevision ?? 0)) {
      return false
    }

    const liveBodies = $chatMessageBodies.get()

    const { changed, liveList } = preserveLiveHistoryRows(
      $chatMessageList.get(),
      liveBodies,
      snapshot,
      activeVoiceMessageId(),
      $runtimeRevision.get()
    )

    const inFlight = $chatTurnInFlight.get()

    if (liveList.length === 0) {
      conversationVoiceSink().cancel($chatSessionId.get())
    }

    if (info) {
      hydrateSessionInfo(info)
    }

    const projection = projectHistory(messages)
    const boundary = truncated && messages[0]?.id

    if (boundary) {
      const earlier = $chatMessageList.get().filter(row => {
        const id = historyRowMessageId(row)

        return id && compareResourceIds(id, boundary) < 0
      })

      projection.items.unshift(...earlier)

      for (const row of earlier) {
        projection.bodies[row.id] = liveBodies[row.id]
      }
    }

    if (liveList.length > 0) {
      // 活行与投影结果合并后只落库一次，保持展示连续。
      commitHistory(mergeLiveHistoryRows(projection, liveList, liveBodies), info)
      $lastAssistantStreaming.set(liveList.some(item => liveBodies[item.id]?.streaming))
    } else {
      commitHistory(projection, info)
    }

    $chatTurnInFlight.set(changed ? inFlight : (info?.running ?? inFlight))

    return true
  }

  return {
    mergeHistoryPage,
    setReplyQuote,
    hydrateEditedChatMessages,
    replaceAssistantReplyMessage,
    hydrateChatMessages,
    applyRemoteSnapshot,
    acceptsCoveredVoice,
    resetChatMessages,
    historyRevision,
    captureHistorySync,
    hydrateSyncedChatMessages
  }
}
