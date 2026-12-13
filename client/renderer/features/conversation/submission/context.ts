import type { PromptSubmissionResult, SessionMessage } from '@protocol'

import type { GatewayEventPayloads } from '../../../../../shared/api.generated'
import type { ApiError } from '../../../../../shared/errors'
import type { createTurnCancellation } from '../../../../../shared/turn-cancellation'
import type { ChatMessageController } from '../chat-message-controller'
import type { ConversationSubmission } from '../chat-requests'
import type { ConversationState } from '../chat-runtime-state'

export interface SubmissionBase {
  state: ConversationState
  messages: ChatMessageController
  isCurrent: () => boolean
  onReplyReplaced: (replacedMessageId: string, message: SessionMessage) => void
  settledRequests: Set<string>
  readonly actions: SubmissionPeers
}

interface SubmissionPeers {
  cancellation: ReturnType<typeof createTurnCancellation>
  rememberSettled: (requestId: string) => void
  submitPendingBatch: () => void
  recoverUnconfirmedSubmission: (failure?: unknown) => Promise<void>
  submitPrepared: (request: ConversationSubmission, retryBusy?: (error: ApiError) => boolean) => Promise<void>
  cancelPendingFlush: () => void
  preparePromptSubmission: (
    params: Omit<ConversationSubmission, 'request_id'>,
    bubbleIds?: string[]
  ) => ConversationSubmission
  mergePersistedUserMessages: (
    messages: SessionMessage[],
    requestId?: string,
    ids?: string[],
    trackActive?: boolean
  ) => void
  applySessionState: (event: Partial<GatewayEventPayloads['session.state']>) => void
  acceptPromptSubmission: (result: PromptSubmissionResult) => void
  cancellationRequested: (requestId: string) => boolean
  observeRejectedSubmission: (params: ConversationSubmission, error: unknown) => void
  isPromptUnconfirmed: (requestId: unknown) => boolean
}
