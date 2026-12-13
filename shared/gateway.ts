import { type ApiOperations, EVENT_POLICIES, type GatewayEventPayloads, type RpcOperations } from './api.generated'
import { isDiaryEntry } from './archive-search'
import { isMessageQuote } from './chat-quote-data'
import { ApiError } from './errors'
import { isRecord } from './is-record'
import {
  validCommand,
  validHistoryMessages,
  validMediaItem,
  validReplyBubble,
  validSessionInfo,
  validUndoAnchor,
  validVideoQueue
} from './message-content'
import { isTopicFeedbackSnapshot } from './protocol'
import { compareResourceIds, isResourceId, isResourceIdAtLeast } from './resource-id'
import { hasText, isCount, isDateTime, isNullableText, isTimestampMs, validList } from './validation'
import { isReactionVisual, validPlayCommand } from './visuals'
export { isJsonValue } from './errors'
export type { JsonValue } from './errors'

export type RpcMethod = keyof RpcOperations
export type RpcRequest<Method extends RpcMethod> = RpcOperations[Method]['request']
export type RpcResponse<Method extends RpcMethod> = RpcOperations[Method]['response']
export type SessionSnapshot = ApiOperations['sessions.snapshot']['response'] & {
  snapshot_read_id?: number
}
export type SnapshotLoader = (streamId: string | undefined, signal: AbortSignal) => Promise<SessionSnapshot>
export type GatewayRecovery = RpcResponse<'gateway.resume'>

const SNAPSHOT_ATTEMPTS = 4
const SNAPSHOT_BUFFER_LIMIT = 500
// 恢复响应之前可收到重放、保留的取消帧和一批待发送帧。
const RESUME_BUFFER_LIMIT = 4096
const PROBE_TIMEOUT_MS = 3000
let nextSnapshotReadId = 0

export type GatewayNetworkEvent = {
  [Event in keyof GatewayEventPayloads]: {
    type: Event
    payload: GatewayEventPayloads[Event]
    seq?: number
    stream_id?: string
    session_id?: string
  }
}[keyof GatewayEventPayloads]

export interface SnapshotCoveredEvent {
  readId: number
  turnStatus?: string
}

export type GatewayEvent =
  | (GatewayNetworkEvent & {
      coveredBySnapshot?: SnapshotCoveredEvent
      /** 本机缓冲收帧时间。null 表示恢复或旧连接，未设置时立即交付。 */
      voiceReceivedAt?: number | null
    })
  | {
      type: 'session.snapshot'
      payload: SessionSnapshot
      session_id: string
      stream_id?: string
      seq?: number
    }

export interface GatewaySocketEvent {
  readonly type: string
  readonly data?: unknown
  readonly code?: number
}

export interface GatewaySocket {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: (event: GatewaySocketEvent) => void): void
  removeEventListener(type: string, listener: (event: GatewaySocketEvent) => void): void
}

export type ConnectionState = 'closed' | 'connecting' | 'error' | 'idle' | 'open'

export class SpiritAgentRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown
  ) {
    super(message)
    this.name = 'SpiritAgentRpcError'
  }
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface BufferedSnapshotEvent {
  event: GatewayNetworkEvent
  liveSocket: GatewaySocket | null
  voiceReceivedAt: number | null
}

interface SnapshotRead {
  promise: Promise<SessionSnapshot>
  snapshot?: SessionSnapshot
  snapshotScope?: AbortSignal
  dispatching: boolean
  failed: boolean
  drained: Promise<void>
  finishDrain: () => void
}

interface SessionStream {
  hasBaseline: boolean
  events: BufferedSnapshotEvent[]
  read?: SnapshotRead
}

export function validSnapshot(snapshot: SessionSnapshot, sessionId: string): boolean {
  if (
    !isResourceId(sessionId) ||
    snapshot?.session_id !== sessionId ||
    !isCount(snapshot.history_revision) ||
    !validSessionInfo(snapshot.info) ||
    !isCount(snapshot.message_count) ||
    !isTimestampMs(snapshot.last_active) ||
    !validHistoryMessages(snapshot.messages)
  ) {
    return false
  }
  const { active_turn: turn, last_submission: last, stream_id, current_seq, messages, next_cursor } = snapshot
  return (
    (stream_id === null
      ? current_seq === null
      : typeof stream_id === 'string' && stream_id.length > 0 && isCount(current_seq)) &&
    (snapshot.truncated === true
      ? messages.length > 0 && next_cursor === messages[0].id
      : snapshot.truncated === false && next_cursor === null) &&
    (turn === null ||
      (turn &&
        typeof turn.request_id === 'string' &&
        turn.request_id.length > 0 &&
        typeof turn.running === 'boolean' &&
        typeof turn.text === 'string' &&
        typeof turn.reasoning === 'string' &&
        (turn.reply_to == null || isMessageQuote(turn.reply_to)) &&
        (turn.assistant_message_id === null || isResourceId(turn.assistant_message_id)) &&
        (turn.replace_reply_message_id === null || isResourceId(turn.replace_reply_message_id)) &&
        validList(
          turn.tools,
          tool =>
            isRecord(tool) &&
            typeof tool.status === 'string' &&
            (tool.name === null || typeof tool.name === 'string') &&
            (tool.call_id === null || typeof tool.call_id === 'string')
        ) &&
        validList(turn.message_ids, isResourceId) &&
        validList(turn.bubbles, validReplyBubble) &&
        validHistoryMessages(turn.messages))) &&
    (last === null ||
      (last &&
        typeof last.request_id === 'string' &&
        last.request_id.length > 0 &&
        typeof last.status === 'string' &&
        (last.error === null || typeof last.error === 'string') &&
        (last.retry_message_id === null || isResourceId(last.retry_message_id)) &&
        (last.replace_reply_message_id === null || isResourceId(last.replace_reply_message_id)) &&
        (last.result_message_id === null || isResourceId(last.result_message_id)) &&
        validList(last.message_ids, isResourceId)))
  )
}

function validRpcResult(method: RpcMethod, result: unknown): boolean {
  if (!isRecord(result)) {
    return false
  }
  switch (method) {
    case 'companion.signal':
      return typeof result.queued === 'boolean'
    case 'tool.result':
      return result.status === 'accepted' || result.status === 'no_longer_pending'
    case 'tools.sync':
      return isCount(result.count)
    case 'gateway.ack':
      return isCount(result.acked) && isCount(result.pruned)
    case 'gateway.resume':
    case 'gateway.ping':
      return true
  }
}

const optionalId = (id: unknown) => id === null || isResourceId(id)

function validDelivery(event: GatewayNetworkEvent): boolean {
  const { payload, session_id } = event
  if (
    (EVENT_POLICIES[event.type].baseline || event.type === 'session.state' || event.type.startsWith('message.')) &&
    !session_id
  ) {
    return false
  }
  if (
    'session_id' in payload &&
    payload.session_id != null &&
    (!isResourceId(payload.session_id) || (session_id && payload.session_id !== session_id))
  ) {
    return false
  }
  if ('reply_to' in payload && payload.reply_to != null && !isMessageQuote(payload.reply_to)) {
    return false
  }
  if (
    'request_id' in payload &&
    payload.request_id != null &&
    (typeof payload.request_id !== 'string' || !payload.request_id)
  ) {
    return false
  }
  if (
    'replace_reply_message_id' in payload &&
    payload.replace_reply_message_id != null &&
    !isResourceId(payload.replace_reply_message_id)
  ) {
    return false
  }
  switch (event.type) {
    case 'companion.appearance_preparation.updated':
      return isResourceId(event.payload.avatar_id)
    case 'companion.visual_identity.updated':
      return isResourceId(event.payload.avatar_id) && isCount(event.payload.revision)
    case 'companion.life.updated': {
      const { revision, pursuit_id, step_id, event_key } = event.payload
      return (
        (revision === null || isCount(revision)) &&
        optionalId(pursuit_id) &&
        optionalId(step_id) &&
        isNullableText(event_key)
      )
    }
    case 'companion.mood':
      return hasText(event.payload.mood)
    case 'companion.outfit.updated':
      return optionalId(event.payload.outfit_id)
    case 'companion.reaction':
      return isReactionVisual(event.payload) && isDateTime(event.payload.occurred_at)
    case 'companion.rhythm.updated':
      return isCount(event.payload.revision)
    case 'companion.scene.updated':
      return optionalId(event.payload.scene_id)
    case 'companion.topic_feedback.updated':
      return isTopicFeedbackSnapshot(event.payload)
    case 'compress.completed':
      return (
        typeof event.payload.text === 'string' &&
        typeof event.payload.subtype === 'string' &&
        optionalId(event.payload.message_id)
      )
    case 'error':
      return typeof event.payload.message === 'string' && optionalId(event.payload.retry_message_id)
    case 'media.review.updated':
      return isResourceId(event.payload.job_id)
    case 'memory.changed':
      return typeof event.payload.system_preset_id === 'string' && optionalId(event.payload.memory_id)
    case 'companion.diary.created':
      return isDiaryEntry(event.payload)
    case 'companion.voice.updated':
      return (
        typeof event.payload.voice_id === 'string' &&
        event.payload.voice_id.length > 0 &&
        isCount(event.payload.version)
      )
    case 'companion.visual.play':
      return validPlayCommand(event.payload)
    case 'companion.visual.playback':
      return (
        typeof event.payload.play_id === 'string' &&
        event.payload.play_id.length > 0 &&
        ['queued', 'claimed', 'started', 'finished', 'failed', 'expired'].includes(event.payload.status)
      )
    case 'companion.visual.updated':
      return isCount(event.payload.version)
    case 'command.result':
      return isResourceId(session_id) && validCommand(event.payload, session_id)
    case 'session.list_changed':
      return isResourceId(event.payload.session_id) && typeof event.payload.deleted === 'boolean'
    case 'session.call_recorded':
      return isResourceId(event.payload.session_id) && isResourceId(event.payload.record_id)
    case 'message.audio': {
      const { session_id, message_id, audio_url, duration, transcript } = event.payload
      return (
        isResourceId(session_id) &&
        isResourceId(message_id) &&
        typeof audio_url === 'string' &&
        audio_url.length > 0 &&
        (duration === null || (Number.isFinite(duration) && duration >= 0)) &&
        isNullableText(transcript)
      )
    }
    case 'message.delta':
    case 'message.reasoning.delta':
      return typeof event.payload.text === 'string'
    case 'message.bubble':
    case 'message.voice':
    case 'message.media': {
      const data = event.payload
      if (!isResourceId(data.message_id) || !isCount(data.bubble_index) || !validReplyBubble(data.bubble)) {
        return false
      }
      if (event.type === 'message.voice') {
        return isResourceId(event.payload.session_id) && event.payload.bubble.type === 'voice'
      }
      if (event.type === 'message.media') {
        const { bubble, media_id, media_revision } = event.payload
        return (
          isResourceId(event.payload.session_id) &&
          (bubble.type === 'video' || bubble.type === 'image') &&
          bubble.media_id === media_id &&
          bubble.media_revision === media_revision
        )
      }
      return true
    }
    case 'message.complete': {
      const { bubbles, message_id, text, reasoning, media, can_replace_reply, decision, usage, cache_usage } =
        event.payload
      return (
        optionalId(message_id) &&
        typeof can_replace_reply === 'boolean' &&
        isNullableText(text) &&
        isNullableText(reasoning) &&
        (decision === null || decision === 'silent' || decision === 'deferred') &&
        (usage === null ||
          (isRecord(usage) && Object.values(usage).every(value => value === null || isCount(value)))) &&
        (cache_usage === null ||
          (isRecord(cache_usage) &&
            isCount(cache_usage.request_count) &&
            isCount(cache_usage.reported_request_count) &&
            (cache_usage.cache_hit_rate === null || Number.isFinite(cache_usage.cache_hit_rate)) &&
            (cache_usage.input_tokens === null || isCount(cache_usage.input_tokens)) &&
            (cache_usage.cached_input_tokens === null || isCount(cache_usage.cached_input_tokens)))) &&
        (media === null || validList(media, validMediaItem)) &&
        (bubbles === null || validList(bubbles, validReplyBubble))
      )
    }
    case 'message.deleted':
      return (
        isResourceId(event.payload.session_id) &&
        isCount(event.payload.deleted_count) &&
        validUndoAnchor(event.payload.anchor) &&
        validHistoryMessages(event.payload.messages)
      )
    case 'message.edited':
      return isResourceId(event.payload.session_id) && validHistoryMessages(event.payload.messages)
    case 'message.persisted': {
      const { message_ids, messages, role } = event.payload
      return (
        Array.isArray(message_ids) &&
        validHistoryMessages(messages) &&
        message_ids.length === messages.length &&
        messages.every((message, i) => message.id === message_ids[i] && message.role === role)
      )
    }
    case 'message.replaced':
      return (
        isResourceId(event.payload.session_id) &&
        isCount(event.payload.history_revision) &&
        isResourceId(event.payload.replaced_message_id) &&
        validHistoryMessages([event.payload.message])
      )
    case 'message.media_delivery':
      return (
        isResourceId(event.payload.session_id) &&
        isResourceId(event.payload.message_id) &&
        isResourceId(event.payload.inbox_position) &&
        compareResourceIds(event.payload.inbox_position, event.payload.message_id) >= 0
      )
    case 'session.state':
      return (
        typeof event.payload.running === 'boolean' &&
        typeof event.payload.status === 'string' &&
        isNullableText(event.payload.error) &&
        optionalId(event.payload.result_message_id) &&
        (event.payload.messages === null || validHistoryMessages(event.payload.messages))
      )
    case 'companion.message':
      return (
        isResourceId(event.payload.session_id) &&
        typeof event.payload.is_main === 'boolean' &&
        typeof event.payload.notify_desktop === 'boolean' &&
        typeof event.payload.read_aloud === 'boolean' &&
        isTimestampMs(event.payload.timestamp) &&
        (event.payload.gesture_at === null || isDateTime(event.payload.gesture_at)) &&
        isResourceId(event.payload.message_id) &&
        validList(event.payload.bubbles, validReplyBubble)
      )
    case 'system.notification': {
      const { kind, title, message, session_id } = event.payload
      return (
        (kind === 'success' || kind === 'error') &&
        typeof title === 'string' &&
        typeof message === 'string' &&
        isResourceId(session_id)
      )
    }
    case 'tool.start':
    case 'tool.complete':
      return (
        event.payload.status === (event.type === 'tool.start' ? 'running' : 'complete') &&
        isNullableText(event.payload.name) &&
        isNullableText(event.payload.call_id)
      )
    case 'tool.call':
      return (
        hasText(event.payload.name) &&
        hasText(event.payload.call_id) &&
        typeof event.payload.headless === 'boolean' &&
        isRecord(event.payload.args)
      )
    case 'tool.cancel':
      return hasText(event.payload.call_id)
    case 'video_gen.queue': {
      const { task_id, media_id, video_queue } = event.payload
      return hasText(task_id) && isNullableText(media_id) && validVideoQueue(video_queue)
    }
    case 'video_gen.completed': {
      const { task_id, url, media, warning } = event.payload
      return hasText(task_id) && hasText(url) && validList(media, validMediaItem) && isNullableText(warning)
    }
    case 'video_gen.failed': {
      const { task_id, error, status_message_id, status_text } = event.payload
      return hasText(task_id) && isNullableText(error) && optionalId(status_message_id) && isNullableText(status_text)
    }
    case 'message.start':
    case 'message.break':
    case 'companion.action.updated':
    case 'companion.diary.read':
    case 'companion.visual.initial_requested':
    case 'companion.visual.presentation_updated':
      return true
  }
}

function coversMediaDelivery(messages: SessionSnapshot['messages'], messageId: string, inboxPosition: string): boolean {
  // 会话快照由服务端按消息 ID 升序产出。转成 Number 会丢失 BIGINT 精度。
  let lower = 0
  let upper = messages.length - 1
  while (lower <= upper) {
    const middle = (lower + upper) >>> 1
    const message = messages[middle]
    const order = compareResourceIds(message.id, messageId)
    if (order === 0) {
      return isResourceIdAtLeast(message.inbox_position, inboxPosition)
    }
    if (order < 0) {
      lower = middle + 1
    } else {
      upper = middle - 1
    }
  }
  return false
}

function snapshotCoversEvent(event: GatewayEvent, snapshot: SessionSnapshot): boolean {
  return (
    event.type !== 'session.snapshot' &&
    event.stream_id === snapshot.stream_id &&
    event.seq !== undefined &&
    snapshot.current_seq !== null &&
    event.seq <= snapshot.current_seq &&
    (event.type !== 'message.media_delivery' ||
      coversMediaDelivery(snapshot.messages, event.payload.message_id, event.payload.inbox_position)) &&
    (event.type !== 'command.result' || Boolean(event.payload.result.hydrate)) &&
    EVENT_POLICIES[event.type].recovery === 'session'
  )
}

export function eventsAfterSnapshot(events: GatewayEvent[], snapshot: SessionSnapshot): GatewayEvent[] {
  return events.filter(event => !snapshotCoversEvent(event, snapshot))
}

export class JsonRpcGatewayClient {
  private nextId = 0
  private readonly pending = new Map<number, PendingCall>()
  private socket: GatewaySocket | null = null
  private state: ConnectionState = 'idle'
  private closeCode: number | null = null
  private receivedSeq = 0
  private acknowledgedSeq = 0
  private activeStreamId = ''
  private recovery: GatewayRecovery | null = null
  private recovering = false
  private heldEvents: GatewayNetworkEvent[] = []
  private readonly sessions = new Map<string, SessionStream>()
  private snapshotScope = new AbortController()
  private forceSnapshot = false
  private ackTimer: ReturnType<typeof setTimeout> | undefined
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined
  private lastMessageAt = 0
  private lifetime = new AbortController()
  private readonly eventHandlers = new Set<(event: GatewayEvent) => void>()
  private readonly stateHandlers = new Set<(state: ConnectionState) => void>()

  constructor(
    private readonly createSocket: (url: string) => GatewaySocket,
    private readonly onConsumerError: (error: unknown) => void,
    private readonly keepCoveredEvent?: (event: GatewayNetworkEvent) => boolean
  ) {}

  get connectionState(): ConnectionState {
    return this.state
  }
  get lastCloseCode(): number | null {
    return this.closeCode
  }
  get streamId(): string {
    return this.activeStreamId
  }
  get sequence(): number {
    return this.receivedSeq
  }
  get lastRecovery(): GatewayRecovery | null {
    return this.recovery
  }

  onEvent(handler: (event: GatewayEvent) => void): () => void {
    this.eventHandlers.add(handler)
    return () => this.eventHandlers.delete(handler)
  }

  onState(handler: (state: ConnectionState) => void): () => void {
    this.stateHandlers.add(handler)
    handler(this.state)
    return () => this.stateHandlers.delete(handler)
  }

  synchronize(sessionId: string, load: SnapshotLoader): Promise<SessionSnapshot> {
    const lifetime = this.lifetime.signal
    const session = this.sessions.get(sessionId) ?? { hasBaseline: false, events: [] }
    const pending = session.read
    if (pending) {
      // 只共享尚未交付的读取。收到回执后立即重取也必须越过本次缓冲事件。
      if (pending.failed || pending.dispatching || pending.snapshot) {
        return pending.drained.then(() => {
          lifetime.throwIfAborted()
          return this.synchronize(sessionId, load)
        })
      }
      return pending.promise
    }

    let finishDrain = () => {}
    const drained = new Promise<void>(resolve => {
      finishDrain = resolve
    })
    const readId = ++nextSnapshotReadId
    const promise = Promise.resolve()
      .then(() =>
        this.loadSnapshot(load, lifetime, (result, scope) => {
          if (!validSnapshot(result, sessionId)) {
            throw new Error('Invalid conversation snapshot')
          }
          const snapshot = { ...result, snapshot_read_id: readId }
          if (
            !this.dispatchEvent({
              type: 'session.snapshot',
              session_id: sessionId,
              payload: snapshot,
              ...(snapshot.stream_id ? { stream_id: snapshot.stream_id } : {})
            })
          ) {
            throw new Error('Conversation snapshot delivery failed')
          }
          read.snapshot = snapshot
          read.snapshotScope = scope
          return snapshot
        })
      )
      .catch(error => {
        read.failed = true
        throw error
      })
      .finally(() => {
        setTimeout(() => {
          try {
            if (!lifetime.aborted) {
              this.drainSnapshot(sessionId, session, read, readId)
            }
          } finally {
            finishDrain()
          }
        }, 0)
      })
    const read: SnapshotRead = {
      promise,
      drained,
      finishDrain,
      dispatching: false,
      failed: false
    }
    session.read = read
    this.sessions.set(sessionId, session)
    return promise
  }

  private async loadSnapshot(
    load: SnapshotLoader,
    lifetime: AbortSignal,
    accept: (snapshot: SessionSnapshot, scope: AbortSignal) => SessionSnapshot
  ): Promise<SessionSnapshot> {
    for (let attempt = 1; attempt <= SNAPSHOT_ATTEMPTS; attempt++) {
      lifetime.throwIfAborted()
      const scope = this.snapshotScope.signal
      const stream = this.state === 'open' ? this.activeStreamId : undefined
      const signal = AbortSignal.any([lifetime, scope])
      let result: SessionSnapshot
      try {
        result = await load(stream, signal)
      } catch (error) {
        lifetime.throwIfAborted()
        if (scope.aborted) {
          continue
        }
        if (attempt === SNAPSHOT_ATTEMPTS || !(error instanceof ApiError && (error.isNetwork || error.isServerError))) {
          throw error
        }
        await new Promise(resolve => setTimeout(resolve, 250 * attempt))
        continue
      }
      lifetime.throwIfAborted()
      const activeStream = this.state === 'open' ? this.activeStreamId : null
      if (
        !scope.aborted &&
        result.stream_id === activeStream &&
        (activeStream === null || result.current_seq !== null)
      ) {
        return accept(result, scope)
      }
    }
    throw new ApiError(null, {
      code: 'network_error',
      message: '实时连接持续变化，未能同步当前会话',
      details: null,
      request_id: ''
    })
  }

  private drainSnapshot(sessionId: string, session: SessionStream, read: SnapshotRead, readId: number): void {
    const { snapshot } = read
    const current = snapshot?.stream_id === this.activeStreamId && !read.snapshotScope?.aborted ? snapshot : undefined
    const hadBaseline = session.hasBaseline
    const turnStatuses = new Map<string, string>()
    if (this.keepCoveredEvent && current && hadBaseline && this.socket) {
      // 同一批缓冲中的终态同时核对快照内和快照后的语音气泡。
      for (const { event, liveSocket } of session.events) {
        if (liveSocket !== this.socket || event.stream_id !== current.stream_id) {
          continue
        }
        if (event.type === 'session.state' && event.payload.running === false && event.payload.request_id) {
          turnStatuses.set(event.payload.request_id, event.payload.status)
        } else if (event.type === 'error' && event.payload.request_id && !turnStatuses.has(event.payload.request_id)) {
          turnStatuses.set(event.payload.request_id, 'failed')
        }
      }
    }

    const waiting: BufferedSnapshotEvent[] = []
    read.dispatching = true
    try {
      for (const item of session.events) {
        const { event, liveSocket, voiceReceivedAt } = item
        if (event.stream_id !== this.activeStreamId) {
          continue
        }
        if (!hadBaseline && !current && EVENT_POLICIES[event.type].baseline) {
          waiting.push(item)
          continue
        }
        const fromCurrentSocket = liveSocket !== null && liveSocket === this.socket
        let covered: SnapshotCoveredEvent | undefined
        if (current && snapshotCoversEvent(event, current)) {
          if (!fromCurrentSocket || !hadBaseline || !this.keepCoveredEvent?.(event)) {
            continue
          }
          const requestId = event.type === 'message.bubble' ? event.payload.request_id : null
          covered = {
            readId,
            turnStatus: requestId ? turnStatuses.get(requestId) : undefined
          }
        }
        this.dispatchNetworkEvent(event, fromCurrentSocket ? voiceReceivedAt : null, covered)
        if (this.forceSnapshot || this.sessions.get(sessionId) !== session) {
          break
        }
      }
    } finally {
      session.hasBaseline = !this.forceSnapshot && (hadBaseline || current !== undefined)
      session.events = this.forceSnapshot ? [] : waiting
      session.read = undefined
      if (!session.hasBaseline && session.events.length === 0 && this.sessions.get(sessionId) === session) {
        this.sessions.delete(sessionId)
      }
      if (read.failed && !session.hasBaseline && session.events.length) {
        // 首次读取失败且有增量在等基线时，不能永久卡住整个连接的 ACK。
        this.requireSnapshot('baseline_failed')
      } else {
        this.scheduleAck()
      }
    }
  }

  private requireSnapshot(reason: string): void {
    this.forceSnapshot = true
    this.resetSnapshotScope()
    this.resetTransport(reason)
  }

  private resetSnapshotScope(): void {
    this.snapshotScope.abort()
    this.snapshotScope = new AbortController()
    for (const [sessionId, session] of this.sessions) {
      if (session.read) {
        session.hasBaseline = false
        session.events = []
      } else {
        this.sessions.delete(sessionId)
      }
    }
  }

  private validRecovery(result: GatewayRecovery): boolean {
    if (
      !result ||
      !isCount(result.current_seq) ||
      typeof result.stream_id !== 'string' ||
      !result.stream_id ||
      !validList(result.pending_calls, hasText)
    ) {
      return false
    }
    if (
      this.heldEvents.some(
        event => event.stream_id !== result.stream_id || event.seq === undefined || event.seq > result.current_seq
      )
    ) {
      return false
    }
    // 服务端先冲刷重放帧再发送水位。完整回源只补发部分取消帧，允许序号不连续。
    if (result.recovery === 'snapshot_required') {
      return true
    }
    if (result.recovery !== 'replayed' || this.forceSnapshot || result.stream_id !== this.activeStreamId) {
      return false
    }
    let cursor = this.receivedSeq
    for (const event of this.heldEvents) {
      if (event.seq === undefined || event.seq > cursor + 1) {
        return false
      }
      cursor = Math.max(cursor, event.seq)
    }
    return cursor === result.current_seq
  }

  async connect(url: string): Promise<void> {
    if (this.socket?.readyState === 1 || this.state === 'connecting') {
      return
    }
    this.closeCode = null
    this.acknowledgedSeq = 0
    this.recovering = true
    this.heldEvents = []
    this.setState('connecting')
    if (this.connectionState !== 'connecting') {
      return
    }
    let socket: GatewaySocket
    try {
      socket = this.createSocket(url)
    } catch (error) {
      this.recovering = false
      this.setState('error')
      throw error
    }
    this.socket = socket
    socket.addEventListener('message', event => {
      if (this.socket === socket) {
        this.handleMessage(event.data)
      }
    })
    socket.addEventListener('close', event => {
      this.dropSocket(socket, event.code ?? null)
    })
    try {
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: Error): void => {
          clearTimeout(timer)
          socket.removeEventListener('open', opened)
          socket.removeEventListener('error', failed)
          socket.removeEventListener('close', failed)
          if (error) {
            reject(error)
          } else {
            resolve()
          }
        }
        const opened = (): void => finish()
        const failed = (): void => finish(new Error('Could not connect to SpiritAgent gateway'))
        const timer = setTimeout(failed, 15_000)
        socket.addEventListener('open', opened)
        socket.addEventListener('error', failed)
        socket.addEventListener('close', failed)
      })
      if (this.socket !== socket) {
        throw new Error('SpiritAgent gateway connection changed')
      }
      const recovery = await this.request('gateway.resume', {
        ...(!this.forceSnapshot && this.activeStreamId
          ? { stream_id: this.activeStreamId, last_seq: this.receivedSeq }
          : {})
      })
      if (this.socket !== socket) {
        throw new Error('SpiritAgent gateway connection changed')
      }
      if (!this.validRecovery(recovery)) {
        this.forceSnapshot = true
        this.resetSnapshotScope()
        throw new Error('Invalid or incomplete gateway replay')
      }
      this.receivedSeq =
        this.activeStreamId === recovery.stream_id ? Math.min(this.receivedSeq, recovery.current_seq) : 0
      if (this.activeStreamId !== recovery.stream_id || recovery.recovery === 'snapshot_required') {
        this.resetSnapshotScope()
      }
      this.forceSnapshot = false
      this.activeStreamId = recovery.stream_id
      this.recovery = recovery
      this.recovering = false
      const held = this.heldEvents
      this.heldEvents = []
      for (const event of held) {
        this.acceptEvent(event)
        if (this.socket !== socket) {
          throw new Error('SpiritAgent gateway connection changed')
        }
      }
      if (recovery.recovery === 'snapshot_required') {
        this.receivedSeq = Math.max(this.receivedSeq, recovery.current_seq)
      }
      this.lastMessageAt = Date.now()
      this.startHeartbeat()
      this.setState('open')
      this.scheduleAck()
    } catch (error) {
      if (this.socket === socket) {
        this.socket = null
        socket.close()
        this.recovering = false
        this.heldEvents = []
        this.rejectPending(new Error('SpiritAgent gateway connection closed'))
        this.setState('error')
      }
      throw error
    }
  }

  close(): void {
    this.lifetime.abort(
      new ApiError(null, {
        code: 'cancelled',
        message: 'Snapshot owner changed',
        details: null,
        request_id: ''
      })
    )
    this.lifetime = new AbortController()
    for (const session of this.sessions.values()) {
      session.read?.finishDrain()
    }
    this.sessions.clear()
    this.activeStreamId = ''
    this.receivedSeq = 0
    this.recovery = null
    this.forceSnapshot = false
    this.stopTimers()
    const socket = this.socket
    this.socket = null
    socket?.close()
    this.recovering = false
    this.heldEvents = []
    this.rejectPending(new Error('SpiritAgent gateway connection closed'))
    this.setState('closed')
  }

  request<Method extends RpcMethod>(
    method: Method,
    params: RpcRequest<Method>,
    timeoutMs = 30_000
  ): Promise<RpcResponse<Method>> {
    const socket = this.socket
    if (!socket || socket.readyState !== 1) {
      return Promise.reject(new Error('SpiritAgent gateway is not connected'))
    }
    const id = ++this.nextId
    return new Promise<RpcResponse<Method>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('Gateway control timed out: ' + method))
      }, timeoutMs)
      this.pending.set(id, {
        timer,
        reject,
        resolve: value => {
          if (!validRpcResult(method, value)) {
            reject(new Error('Invalid gateway response for ' + method))
          } else {
            resolve(value as RpcResponse<Method>)
          }
        }
      })
      try {
        socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private handleMessage(raw: unknown): void {
    let frame: unknown
    try {
      frame = typeof raw === 'string' ? JSON.parse(raw) : null
    } catch {
      frame = null
    }
    if (!isRecord(frame) || frame.jsonrpc !== '2.0') {
      return this.invalidFrame()
    }
    this.lastMessageAt = Date.now()
    if (typeof frame.id === 'number') {
      const pending = this.pending.get(frame.id)
      if (!pending) {
        return
      }
      clearTimeout(pending.timer)
      this.pending.delete(frame.id)
      if (isRecord(frame.error)) {
        pending.reject(
          new SpiritAgentRpcError(
            typeof frame.error.code === 'number' ? frame.error.code : -32603,
            typeof frame.error.message === 'string' ? frame.error.message : 'Gateway control failed',
            frame.error.data
          )
        )
      } else if ('result' in frame && !('error' in frame)) {
        pending.resolve(frame.result)
      } else {
        pending.reject(new Error('Invalid gateway response'))
      }
      return
    }
    const params = frame.params
    if (
      frame.method !== 'event' ||
      !isRecord(params) ||
      typeof params.type !== 'string' ||
      !Object.hasOwn(EVENT_POLICIES, params.type) ||
      !isRecord(params.payload) ||
      typeof params.stream_id !== 'string' ||
      !isCount(params.seq) ||
      params.seq < 1 ||
      (params.session_id !== undefined && !isResourceId(params.session_id))
    ) {
      return this.invalidFrame()
    }
    const { type, payload, seq, stream_id, session_id } = params
    const event = {
      type,
      payload,
      seq,
      stream_id,
      session_id
    } as GatewayNetworkEvent
    if (!validDelivery(event) || !stream_id || (this.recovering && this.heldEvents.length >= RESUME_BUFFER_LIMIT)) {
      return this.invalidFrame()
    }
    if (this.recovering) {
      this.heldEvents.push(event)
    } else {
      this.acceptEvent(event)
    }
  }

  private invalidFrame(): void {
    this.requireSnapshot('invalid_frame')
    this.onConsumerError(new Error('Invalid gateway frame'))
  }

  private acceptEvent(event: GatewayNetworkEvent): void {
    if (event.stream_id !== this.activeStreamId || event.seq === undefined) {
      return this.invalidFrame()
    }
    if (event.seq <= this.receivedSeq) {
      this.scheduleAck()
      return
    }
    if (this.state === 'open' && event.seq > this.receivedSeq + 1) {
      this.resetTransport('event_gap', 4001)
      return
    }
    this.receivedSeq = event.seq
    const session = event.session_id ? this.sessions.get(event.session_id) : undefined
    const requiresBaseline = event.session_id && EVENT_POLICIES[event.type].baseline
    const liveSocket = this.state === 'open' ? this.socket : null
    const voiceReceivedAt = liveSocket ? this.lastMessageAt : null
    if (session && (session.read || (requiresBaseline && !session.hasBaseline))) {
      if (session.events.length >= SNAPSHOT_BUFFER_LIMIT && this.socket) {
        this.requireSnapshot('snapshot_buffer_limit')
        return
      }
      session.events.push({ event, liveSocket, voiceReceivedAt })
    } else if (!requiresBaseline || session?.hasBaseline) {
      this.dispatchNetworkEvent(event, liveSocket ? undefined : null)
    }
    this.scheduleAck()
  }

  private dispatchNetworkEvent(
    event: GatewayNetworkEvent,
    voiceReceivedAt: number | null | undefined,
    coveredBySnapshot?: SnapshotCoveredEvent
  ): void {
    if (
      voiceReceivedAt !== undefined &&
      (event.type === 'message.bubble' || event.type === 'message.complete' || event.type === 'companion.message')
    ) {
      this.dispatchEvent({
        ...event,
        voiceReceivedAt,
        ...(coveredBySnapshot ? { coveredBySnapshot } : {})
      })
    } else {
      this.dispatchEvent(event)
    }
  }

  private dispatchEvent(event: GatewayEvent): boolean {
    for (const handler of this.eventHandlers) {
      try {
        handler(event)
      } catch (error) {
        // 消费失败后不可确认本帧，也不能在局部已应用的投影上继续重放。
        this.requireSnapshot('event_delivery_failed')
        this.onConsumerError(error)
        return false
      }
    }
    return true
  }

  private scheduleAck(): void {
    if (this.ackTimer || this.recovering || !this.receivedSeq) {
      return
    }
    this.ackTimer = setTimeout(() => {
      this.ackTimer = undefined
      const socket = this.socket
      if (!this.recovering && this.state === 'open' && socket) {
        // ACK 是连续水位，不能越过任何等待基线的已接收事件。
        let seq = this.receivedSeq
        for (const session of this.sessions.values()) {
          const first = session.events[0]?.event.seq
          if (first !== undefined) {
            seq = Math.min(seq, first - 1)
          }
        }
        if (seq > this.acknowledgedSeq) {
          void this.request('gateway.ack', { seq }).then(
            result => {
              if (this.socket === socket) {
                if (result?.acked !== seq) {
                  return this.invalidFrame()
                }
                this.acknowledgedSeq = Math.max(this.acknowledgedSeq, seq)
              }
            },
            error => {
              if (this.socket === socket) {
                this.resetTransport('ack_failed')
                this.onConsumerError(error)
              }
            }
          )
        }
      }
    }, 1000)
  }

  private startHeartbeat(): void {
    this.heartbeatTimer = setInterval(() => {
      if (Date.now() - this.lastMessageAt > 30_000) {
        this.resetTransport('heartbeat')
      } else if (Date.now() - this.lastMessageAt > 15_000) {
        void this.request('gateway.ping', {}).catch(() => {})
      }
    }, 15_000)
  }

  async probe(): Promise<void> {
    const socket = this.socket
    if (!socket || this.state !== 'open') {
      return
    }
    try {
      await this.request('gateway.ping', {}, PROBE_TIMEOUT_MS)
    } catch {
      if (this.socket === socket) {
        this.resetTransport('probe_timeout')
      }
    }
  }

  resetTransport(reason: string, code = 4000): void {
    const socket = this.socket
    if (socket) {
      this.dropSocket(socket, code)
      socket.close(code, reason)
    }
  }

  private dropSocket(socket: GatewaySocket, code: number | null): void {
    if (this.socket !== socket) {
      return
    }
    this.closeCode = code
    this.socket = null
    this.recovering = false
    this.heldEvents = []
    this.stopTimers()
    this.rejectPending(new Error('SpiritAgent gateway connection closed'))
    this.setState('closed')
  }

  private stopTimers(): void {
    clearTimeout(this.ackTimer)
    clearInterval(this.heartbeatTimer)
    this.ackTimer = undefined
    this.heartbeatTimer = undefined
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }

  private setState(state: ConnectionState): void {
    if (this.state === state) {
      return
    }
    this.state = state
    for (const handler of this.stateHandlers) {
      try {
        handler(state)
      } catch (error) {
        this.onConsumerError(error)
      }
    }
  }
}

export class GatewayConnection {
  readonly client: JsonRpcGatewayClient
  private enabled = true
  private blocked = false
  private attempt = 0
  private retryNotBefore = 0
  private connecting: Promise<void> | null = null
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly options: {
      createSocket: (url: string) => GatewaySocket
      url: (streamId?: string) => Promise<string>
      onExpired: () => void
      onError: (error: unknown) => void
      keepCoveredEvent?: (event: GatewayNetworkEvent) => boolean
    }
  ) {
    this.client = new JsonRpcGatewayClient(options.createSocket, options.onError, options.keepCoveredEvent)
    this.client.onState(state => {
      if (this.enabled && (state === 'closed' || state === 'error')) {
        if (this.client.lastCloseCode === 1008 || this.client.lastCloseCode === 4403) {
          this.blocked = true
          this.options.onError(
            new ApiError(403, {
              code: 'gateway_policy_rejected',
              message: '实时连接被拒绝，请检查连接设置后重试',
              details: null,
              request_id: ''
            })
          )
        } else {
          this.schedule()
        }
      }
    })
  }

  connect(): Promise<void> {
    if (!this.enabled || this.blocked || this.client.connectionState === 'open') {
      return Promise.resolve()
    }
    if (this.connecting) {
      return this.connecting
    }
    if (Date.now() < this.retryNotBefore) {
      this.schedule()
      return Promise.resolve()
    }
    this.retryNotBefore = 0
    const task = (async () => {
      try {
        const url = await this.options.url(this.client.streamId || undefined)
        if (!this.enabled) {
          return
        }
        await this.client.connect(url)
        if (!this.enabled || this.client.connectionState !== 'open') {
          return
        }
        this.attempt = 0
        clearTimeout(this.timer)
        this.timer = undefined
      } catch (error) {
        if (!this.enabled) {
          return
        }
        this.options.onError(error)
        if (error instanceof ApiError && error.isLoginExpired) {
          this.blocked = true
          this.options.onExpired()
        } else {
          if (error instanceof ApiError && error.status === 429 && error.retryAfterMs !== undefined) {
            this.retryNotBefore = Date.now() + error.retryAfterMs
            clearTimeout(this.timer)
            this.timer = undefined
          }
          this.schedule()
        }
      }
    })()
    this.connecting = task
    void task.finally(() => {
      if (this.connecting === task) {
        this.connecting = null
      }
    })
    return task
  }

  reconnect(): void {
    this.blocked = false
    this.attempt = 0
    clearTimeout(this.timer)
    this.timer = undefined
    if (this.client.connectionState === 'open') {
      void this.client.probe()
    } else {
      void this.connect()
    }
  }

  close(): void {
    this.enabled = false
    clearTimeout(this.timer)
    this.timer = undefined
    this.client.close()
  }

  private schedule(): void {
    if (!this.enabled || this.blocked || this.timer) {
      return
    }
    const backoff = Math.min(1000 * 2 ** Math.min(this.attempt++, 5), 30_000)
    this.timer = setTimeout(
      () => {
        this.timer = undefined
        void this.connect()
      },
      Math.min(2 ** 31 - 1, Math.max(backoff, this.retryNotBefore - Date.now()))
    )
  }
}
