import type { PendingAttachment } from '@client-shared/ipc/ui-state'
import type {
  ChatAttachment,
  ChatMediaItem,
  CompanionBubble,
  CompanionLinkBubble,
  CompanionMediaBubble,
  MessageQuote,
  QuoteTarget,
  ReplyAudio
} from '@protocol'

export interface ReasoningSource {
  id: string
  text: string
}

export interface ChatMessageListItem {
  id: string
  role: 'user' | 'assistant'
  subtype?: string
  /** 后端 Message.id——fork/undo 回传 source_message_id；hydrate 历史行与活路径绑定后都有值。 */
  backendMessageId?: string
  fromSystem?: boolean
  /** 工具前的独立片段可能跨越分页或快照边界，不能从合并后的正文反拆。 */
  reasoningSources?: ReasoningSource[]
  inboxPosition?: string
  timestamp?: number
}

export interface ChatMessageBody {
  replyTo?: MessageQuote
  paragraphIndex?: number
  callDurationMs?: number
  canReplaceReply?: boolean
  /** 完整用户输入；陪伴拆泡与附件展示文案不能用作编辑原文。 */
  editableText?: string
  replyType?: CompanionBubble['type']
  replyMedia?: CompanionMediaBubble
  replyLink?: CompanionLinkBubble
  replyIndex?: number
  replyAudio?: ReplyAudio | null
  text: string
  reasoning?: string
  streaming?: boolean
  toolName?: string | null
  tools?: string[]
  error?: string
  retryMessageId?: string
  cancelled?: boolean
  requestId?: string
  attachments?: ChatAttachment[]
  media?: ChatMediaItem[]
}

export interface ConversationHistorySync {
  revision: number
  historyRevision: number
  replayReadId: number
  messages: ChatMessageListItem[]
  bodies: Record<string, ChatMessageBody>
}

// 会话权限由 hydrate 注入服务端 kind 和自动化标记。
export type ChatSessionKind = 'special' | 'standard'

export interface PendingPromptItem {
  draft?: { text: string; pending: PendingAttachment[] }
  replyTo?: QuoteTarget
  text: string
  attachments?: ChatAttachment[]
  messageId?: string
}

export interface ChatEditDraft {
  sessionId: string
  sourceMessageId: string
  text: string
  /** 原消息的多模态附件；编辑期只读展示，提交时由服务端随修订消息保留。 */
  attachments?: ChatAttachment[]
}

export interface ChatUndoDraft {
  replyTo?: MessageQuote | null
  session_id: string
  text: string
  pending?: PendingAttachment[]
  merge?: boolean
}

export interface SessionSettings {
  temperature?: number
  context_compression_threshold?: number
  enable_context_compression?: boolean
  reasoning_effort?: string
}

export interface SessionContextUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  contextLimit: number
}

// 伙伴主动说出的瞬时消息，聊天面板收起时以气泡浮出，说完清空；sessionId 存在时点击切到该会话（媒体送达跳转用）。
export interface ProactiveBubbleState {
  text: string
  sessionId?: string
}
