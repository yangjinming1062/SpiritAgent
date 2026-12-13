import type { SnapshotCoveredEvent } from '@/shared/lib/gateway-protocol'
import { getStrings } from '@/shared/strings'
import type { ActiveTurnSnapshot, MessageQuote, SessionMessage, SessionRuntimeInfo, SessionSnapshot } from '@protocol'

import { compareResourceIds, isResourceId } from '../../../../shared/resource-id'

import { historyRowMessageId, mergeLiveHistoryRows, preserveLiveHistoryRows } from './chat-history-projection'
import type { ChatMessageController } from './chat-message-controller'
import type { ConversationState } from './chat-runtime-state'
import type {
  ChatMessageBody,
  ChatMessageListItem,
  ConversationHistorySync,
  ReasoningSource
} from './chat-runtime-types'
import type { ChatSubmissionController } from './chat-submission-controller'
import { rememberSessionSnapshot } from './session-history-cache'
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
    appendCompanionBubbles,
    setAssistantTool
  } = messages.api

  const { projectHistory, clearReplyState, clearInflightReply } = messages.internal
  const { bindTrailingUserMessageIds, mergePersistedUserMessages } = submission

  let lastSnapshotReadId = 0
  let baselineStream: string | null = null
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
    const replacedIndex = original.findIndex(item => item.backendMessageId === replacedMessageId)

    if (
      replacedIndex < 0 &&
      original.some(
        item => item.backendMessageId !== undefined && compareResourceIds(item.backendMessageId, message.id) >= 0
      )
    ) {
      return
    }

    const removed = new Set<string>()

    const keep = original.filter(item => {
      if (item.backendMessageId === replacedMessageId || item.backendMessageId === message.id) {
        removed.add(item.id)

        return false
      }

      return true
    })

    const projected = projectHistory([message], original)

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

    $chatMessageBodies.patchRows(
      [...keep.slice(0, index), ...projected.items, ...keep.slice(index)],
      projected.bodies,
      removed
    )
  }

  // 用从后端加载的会话替换面板的聊天记录；其他窗口可能正在连发或等待提交确认，历史修订不能删掉未落库的输入。
  function hydrateEditedChatMessages(messages: SessionMessage[], info?: SessionRuntimeInfo): void {
    forgetDeletedVoiceMessages(messages)
    state.historyEditRevision++
    state.stores.$olderCursor.set(null)
    $chatTurnInFlight.set(true)
    hydrateChatMessages(messages, info)
  }

  function mergeHistoryPage(incoming: SessionMessage[], beforeId?: string): void {
    let list = $chatMessageList.get()
    const missing = new Map<string, SessionMessage>()
    const boundaries = new Map<string, number>()
    const removed = new Set<string>()

    for (const message of incoming) {
      if (isResourceId(message.id)) {
        missing.set(message.id, message)
      }
    }

    let prefix: ReasoningSource[] | undefined
    let hasReplacement = false
    let afterPage = -1

    for (const [index, row] of list.entries()) {
      if (!missing.size) {
        return
      }

      const id = row.backendMessageId
      const incomingRow = id && missing.get(id)

      // 只有向前连续翻页时，页尾才与游标后的消息相接。
      if (beforeId && afterPage < 0 && !row.fromSystem) {
        const rowId = historyRowMessageId(row)

        if (rowId && compareResourceIds(rowId, beforeId) >= 0) {
          afterPage = index
        }
      }

      // 旧页止于工具调用时，带上本页起点以前的片段，重新合并到这次读到的后文。
      const tail = row.reasoningSources?.at(-1)

      if (!id && tail && missing.has(tail.id)) {
        prefix ??= row.reasoningSources?.filter(source => compareResourceIds(source.id, incoming[0].id) < 0)
        removed.add(row.id)

        continue
      }

      if (id && incomingRow) {
        const position = incomingRow.inbox_position

        if (!position || (row.inboxPosition && compareResourceIds(position, row.inboxPosition) <= 0)) {
          missing.delete(id)

          if (!row.fromSystem) {
            boundaries.set(id, index)
          }
        } else {
          hasReplacement = true
        }
      }

      for (const source of row.reasoningSources ?? []) {
        const message = missing.get(source.id)

        if (message && !message.inbox_position) {
          missing.delete(source.id)
          boundaries.set(source.id, index)
        }
      }
    }

    const items: ChatMessageListItem[] = []
    const bodies: Record<string, ChatMessageBody> = {}
    const batch: SessionMessage[] = []

    // 引用跳转可能已经加载页内的整段对话。按原页中的已知行分段，避免去重后跨回合拼接推理。
    function appendBatch(index: number) {
      if (!batch.length) {
        return
      }

      const part = projectHistory(batch, [], prefix)
      prefix = undefined
      batch.length = 0
      const last = part.items.at(-1)
      const target = list[index]

      if (target && last && !last.backendMessageId && last.reasoningSources) {
        if (target.role === 'assistant') {
          const body = $chatMessageBodies.read(target.id)!
          const reasoning = part.bodies[last.id].reasoning
          part.items.pop()
          delete part.bodies[last.id]
          bodies[target.id] = {
            ...body,
            reasoning: body.reasoning ? `${reasoning}\n\n${body.reasoning}` : reasoning
          }
          list = list.with(index, {
            ...target,
            reasoningSources: last.reasoningSources.concat(target.reasoningSources ?? [])
          })
        } else {
          last.timestamp = target.timestamp
        }
      }

      items.push(...part.items)
      Object.assign(bodies, part.bodies)
    }

    for (const message of incoming) {
      const index = boundaries.get(message.id)

      if (index !== undefined) {
        appendBatch(index)
      } else if (missing.delete(message.id)) {
        batch.push(message)
      }
    }

    appendBatch(afterPage)

    if (removed.size) {
      list = list.filter(row => !removed.has(row.id))
    }

    if (!items.length) {
      if (list !== $chatMessageList.get()) {
        $chatMessageBodies.patchRows(list, bodies, removed)
      }

      return
    }

    const firstId = list[0] && historyRowMessageId(list[0])
    const lastId = historyRowMessageId(items[items.length - 1])

    if (!hasReplacement && (!firstId || (lastId && compareResourceIds(lastId, firstId) < 0))) {
      $chatMessageBodies.patchRows(items.concat(list), bodies, removed)

      return
    }

    const replaceIds = new Set(items.map(row => row.backendMessageId))
    const next = []
    let pageIndex = 0

    // 整页按 ID 并入，已经呈现的实时行保持相对顺序，未绑定的行留在新增历史之后。
    for (const row of list) {
      if (row.backendMessageId && replaceIds.has(row.backendMessageId)) {
        removed.add(row.id)

        continue
      }

      if (pageIndex < items.length) {
        const rowId = historyRowMessageId(row)

        while (pageIndex < items.length) {
          const item = items[pageIndex]
          const itemId = historyRowMessageId(item)

          if (rowId && (!itemId || compareResourceIds(rowId, itemId) <= 0)) {
            break
          }

          next.push(item)
          pageIndex++
        }
      }

      next.push(row)
    }

    for (; pageIndex < items.length; pageIndex++) {
      next.push(items[pageIndex])
    }

    $chatMessageBodies.patchRows(next, bodies, removed)
  }

  function setReplyQuote(id: string, quote?: MessageQuote | null): void {
    if (!quote) {
      return
    }

    const list = $chatMessageList.get()
    const changed: Record<string, ChatMessageBody> = {}

    for (const row of list) {
      if (row.backendMessageId === id) {
        changed[row.id] = { ...$chatMessageBodies.get()[row.id], replyTo: quote }
      }
    }

    if (Object.keys(changed).length) {
      $chatMessageBodies.patchRows(list.slice(), changed)
    }
  }

  function commitHistory(projection: ReturnType<typeof projectHistory>, info?: SessionRuntimeInfo): void {
    $chatMessageBodies.replaceRows(projection.items, projection.bodies)
    $lastAssistantStreaming.set(false)

    // 估算 Token 占用（~3 字符/Token）；分项清零避免切换会话残留，无 info 的本会话重水合沿用当前上下文上限。
    const approxTokens = Math.round(projection.totalChars / 3)
    const contextLimit = info ? info.context_window || 0 : $sessionContextUsage.get().contextLimit
    resetSessionContextUsage(contextLimit, approxTokens)
    $historyHydrated.set(true)
  }

  function hydrateChatMessages(messages: SessionMessage[], info?: SessionRuntimeInfo): void {
    state.historyReplacementRevision++
    baselineStream = null
    lastSnapshotMessageId = undefined
    conversationVoiceSink().cancel($chatSessionId.get())

    if (info) {
      hydrateSessionInfo(info)
    }

    const projection = projectHistory(messages, $chatMessageList.get())
    const previousBodies = $chatMessageBodies.get()

    // 历史更新只替换已落库的内容，保留输入框送出、尚未收到消息编号的行。
    const pendingIds = new Set($pendingPromptBatch.get().map(item => item.messageId))

    const pendingRows = $chatMessageList
      .get()
      .filter(
        item =>
          pendingIds.has(item.id) ||
          (state.submission.submittedBubbleIds.has(item.id) && item.backendMessageId === undefined)
      )

    for (const row of pendingRows) {
      projection.items.push(row)
      projection.bodies[row.id] = previousBodies[row.id]
    }

    commitHistory(projection, info)
  }

  function applyRemoteSnapshot(snapshot: SessionSnapshot, historySync?: ConversationHistorySync): boolean {
    if (
      !isCurrent() ||
      snapshot.session_id !== $chatSessionId.get() ||
      !Array.isArray(snapshot.messages) ||
      !snapshot.info ||
      !Number.isSafeInteger(snapshot.history_revision)
    ) {
      return false
    }

    const readId = snapshot.snapshot_read_id

    if (
      snapshot.history_revision < state.serverHistoryRevision ||
      (readId !== undefined
        ? readId <= lastSnapshotReadId
        : historySync !== undefined && historySync.replayReadId !== lastSnapshotReadId)
    ) {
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
        historySync ?? historyState($chatMessageBodies.get()),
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

    if (readId !== undefined) {
      snapshotVoiceTurns = {
        activeRequestId: snapshot.active_turn?.request_id ?? null,
        lastSubmission: last && { request_id: last.request_id, status: last.status }
      }
      lastSnapshotReadId = readId
    }

    baselineStream = snapshot.stream_id
    rememberSessionSnapshot(snapshot)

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
    const restoredRequestId = snapshot?.request_id ?? $unconfirmedSubmission.get()?.request_id ?? null

    if (restoredRequestId !== previousRequestId && $unconfirmedSubmission.get()) {
      submission.pauseSubmissionRecovery()
    }

    const removed = new Set<string>()

    const keep = $chatMessageList.get().filter(item => {
      const body = bodies[item.id]

      const replaced =
        item.role === 'assistant' &&
        item.backendMessageId === undefined &&
        (body?.streaming ||
          body?.error === getStrings().chat.connectionInterrupted ||
          (body?.requestId && (body.requestId === previousRequestId || body.requestId === snapshot?.request_id)))

      if (replaced) {
        removed.add(item.id)
      }

      return !replaced
    })

    if (removed.size) {
      $chatMessageBodies.patchRows(keep, {}, removed)
    }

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
      appendCompanionBubbles(assistantMessageId, 0, snapshot.bubbles)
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
    $chatMessageBodies.replaceRows([], {})
    state.stores.$olderCursor.set(undefined)
    baselineStream = null
    lastSnapshotMessageId = undefined
    $chatSessionPresetId.set(null)
    $lastAssistantStreaming.set(false)
    $chatTurnInFlight.set(false)
    $replacingReplyMessageId.set(null)
    $turnHadBubbleBreak.set(false)
  }

  const historyRevision = (): number => state.historyReplacementRevision

  const historyState = (bodies: ConversationHistorySync['bodies']): ConversationHistorySync => ({
    revision: $runtimeRevision.get(),
    historyRevision: historyRevision(),
    replayReadId: lastSnapshotReadId,
    messages: $chatMessageList.get(),
    bodies
  })

  const captureHistorySync = () => historyState($chatMessageBodies.snapshot())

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

    const previous = $chatMessageList.get()
    const boundary = truncated && messages[0]?.id
    const prefix: ReasoningSource[] = []

    const earlier =
      boundary &&
      previous.filter(row => {
        const id = historyRowMessageId(row)

        if (id && compareResourceIds(id, boundary) < 0) {
          return true
        }

        // 新快照从已合并的段落中间开始，只带回边界以前的片段。
        for (const source of row.reasoningSources ?? []) {
          if (compareResourceIds(source.id, boundary) < 0) {
            prefix.push(source)
          }
        }

        return false
      })

    const projection = projectHistory(messages, previous, prefix)

    if (earlier) {
      projection.items = earlier.concat(projection.items)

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
    hasHistoryBaseline: (stream: string) => baselineStream === stream,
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
