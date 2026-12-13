import type { SessionMessage } from '@protocol'

import { projectSessionMessages } from './chat-history-projection'
import type { ConversationState } from './chat-runtime-state'
import type { ChatMessageListItem, ReasoningSource } from './chat-runtime-types'
import { nextChatMessageId } from './conversation-state'
import { createAssistantProjection } from './projection/assistant'
import { createRowWriter } from './projection/base'
import { createCompanionBubbleProjection } from './projection/companion-bubble'
import type { ProjectionShared } from './projection/context'
import { createMediaProjection } from './projection/media-bubble'
import { createTerminalProjection } from './projection/terminal'
import { createUserMessageProjection } from './projection/user-message'

/** 消息投影控制器：按依赖顺序装配写入、用户消息、助手回复、逐泡气泡、媒体与终态能力。 */
export function createChatMessageController(state: ConversationState) {
  const shared: ProjectionShared = {
    state,
    mediaUpdates: new Map(),
    videoQueueUpdates: new Map(),
    inflight: null
  }

  const rows = createRowWriter(shared)
  const users = createUserMessageProjection(shared, rows)
  const assistant = createAssistantProjection(shared, rows, users)
  const media = createMediaProjection(shared, rows)
  const bubbles = createCompanionBubbleProjection(shared, rows)
  const terminal = createTerminalProjection(shared, rows, assistant)

  const { lastAssistantMessage: _last, ...assistantActions } = assistant

  return {
    api: {
      pushMediaMessage: users.pushMediaMessage,
      pushUserMessage: users.pushUserMessage,
      ...assistantActions,
      ...bubbles,
      ...media,
      markAssistantTerminal: terminal.markAssistantTerminal
    },
    internal: {
      projectHistory: (messages: SessionMessage[], previous: ChatMessageListItem[] = [], prefix?: ReasoningSource[]) =>
        projectSessionMessages(messages, {
          splitUserBubbles: users.splitUserBubblesEnabled(),
          previous,
          prefix,
          previousBodies: state.stores.$chatMessageBodies.get(),
          nextMessageId: nextChatMessageId,
          projectBubble: rows.companionBubbleBody
        }),
      splitUserBubblesEnabled: users.splitUserBubblesEnabled,
      reconcilePersistedMessages: users.reconcilePersistedMessages,
      clearReplyState: terminal.clearReplyState,
      clearInflightReply: terminal.clearInflightReply
    }
  }
}

export type ChatMessageController = ReturnType<typeof createChatMessageController>
