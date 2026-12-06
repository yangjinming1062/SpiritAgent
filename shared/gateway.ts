import { type ApiOperations, EVENT_POLICIES, type GatewayEventPayloads, type RpcOperations } from './api.generated'
import { ApiError } from './errors'
import { isRecord } from './is-record'
import { compareResourceIds, isResourceIdAtLeast } from './resource-id'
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
      if (
        pending.failed ||
        pending.dispatching ||
        pending.snapshotScope?.aborted ||
        (pending.snapshot && this.state === 'open' && pending.snapshot.stream_id !== this.activeStreamId)
      ) {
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
          const snapshot = { ...result, snapshot_read_id: readId }
          read.snapshot = snapshot
          read.snapshotScope = scope
          this.dispatchEvent({
            type: 'session.snapshot',
            session_id: sessionId,
            payload: snapshot,
            ...(snapshot.stream_id ? { stream_id: snapshot.stream_id } : {})
          })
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
      }
    } finally {
      session.hasBaseline = hadBaseline || current !== undefined
      session.events = waiting
      session.read = undefined
      if (!session.hasBaseline && session.events.length === 0 && this.sessions.get(sessionId) === session) {
        this.sessions.delete(sessionId)
      }
      this.scheduleAck()
    }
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

  async connect(url: string): Promise<void> {
    if (this.socket?.readyState === 1 || this.state === 'connecting') {
      return
    }
    this.closeCode = null
    this.acknowledgedSeq = 0
    this.recovering = true
    this.heldEvents = []
    this.setState('connecting')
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
      const recovery = await this.request('gateway.resume', {
        ...(!this.forceSnapshot && this.activeStreamId
          ? { stream_id: this.activeStreamId, last_seq: this.receivedSeq }
          : {})
      })
      if (this.socket !== socket) {
        throw new Error('SpiritAgent gateway connection changed')
      }
      if (this.activeStreamId !== recovery.stream_id) {
        this.receivedSeq = 0
      }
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
        resolve: value => resolve(value as RpcResponse<Method>)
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
    if (typeof raw !== 'string') {
      return
    }
    let frame: unknown
    try {
      frame = JSON.parse(raw)
    } catch {
      return
    }
    if (!isRecord(frame) || frame.jsonrpc !== '2.0') {
      return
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
      } else if ('result' in frame) {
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
      typeof params.seq !== 'number' ||
      !Number.isSafeInteger(params.seq) ||
      params.seq < 1 ||
      (params.session_id !== undefined && typeof params.session_id !== 'string')
    ) {
      return
    }
    const { type, payload, seq, stream_id, session_id } = params
    const event = {
      type,
      payload,
      seq,
      stream_id,
      session_id
    } as GatewayNetworkEvent
    if (this.recovering) {
      this.heldEvents.push(event)
    } else {
      this.acceptEvent(event)
    }
  }

  private acceptEvent(event: GatewayNetworkEvent): void {
    if (event.stream_id !== this.activeStreamId || event.seq === undefined) {
      return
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
        this.forceSnapshot = true
        this.resetSnapshotScope()
        this.resetTransport('snapshot_buffer_limit')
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

  private dispatchEvent(event: GatewayEvent): void {
    for (const handler of this.eventHandlers) {
      try {
        handler(event)
      } catch (error) {
        this.onConsumerError(error)
      }
    }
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
            () => {
              if (this.socket === socket) {
                this.acknowledgedSeq = Math.max(this.acknowledgedSeq, seq)
              }
            },
            () => {
              if (this.socket === socket) {
                this.scheduleAck()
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
