import type { CompanionMediaBubble, VideoQueueState } from '@protocol'

import type { ConversationState } from '../chat-runtime-state'
import type { ChatMessageBody, ChatMessageListItem } from '../chat-runtime-types'

export interface InflightReply {
  messageId: string
  firstId: string
}

export interface AssistantSnapshot {
  list: ChatMessageListItem[]
  index: number
  item: ChatMessageListItem
  body: ChatMessageBody
}

/** 投影共享的可变引用：媒体补丁缓存与在途逐泡回复身份，由控制器创建后各模块共用。 */
export interface ProjectionShared {
  state: ConversationState
  mediaUpdates: Map<string, CompanionMediaBubble>
  videoQueueUpdates: Map<string, VideoQueueState | null>
  inflight: InflightReply | null
}
