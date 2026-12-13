import { isRecord } from './is-record'
import { validReplyBubble } from './message-content'
import type { CompanionBubble } from './protocol'
import { validAudioBytes } from './realtime-pcm'
import { isCount } from './validation'

const AUDIO_SEND_QUEUE_LIMIT = 32
const CONTROL_SEND_QUEUE_LIMIT = 64

export type CallState =
  | 'idle'
  | 'connecting'
  | 'ringing'
  | 'unanswered'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'ending'
  | 'stopped'
  | 'error'
export interface PlaybackVersion {
  turnSeq: number
  playbackEpoch: number
}
export interface CallAudioFrameMeta extends PlaybackVersion {
  sequence: number
}
export interface CallPart {
  id: number
  bubble: CompanionBubble
  version: PlaybackVersion
}
export interface RealtimeCallSnapshot {
  state: CallState
  muted: boolean
  connectedAt: number | null
  turnSeq: number
  playbackEpoch: number
  error: string | null
  transcript: string
  assistant: string
  part: CallPart | null
}
export interface CallTransport {
  connect(): Promise<void>
  send(data: string | Uint8Array<ArrayBuffer>): Promise<void>
  close(): Promise<void>
}
export interface RealtimeCallControllerOptions {
  sessionId: string
  cleanupError: (error: unknown) => void
  transport: CallTransport
  onSnapshot: (snapshot: RealtimeCallSnapshot) => void
  onAudioFrame: (frame: ArrayBuffer, meta: CallAudioFrameMeta) => void
  onClear: () => void
  onEnded: () => void
}

export const IDLE_CALL: RealtimeCallSnapshot = {
  state: 'idle',
  muted: false,
  connectedAt: null,
  turnSeq: 0,
  playbackEpoch: 0,
  error: null,
  transcript: '',
  assistant: '',
  part: null
}

/** 协议状态独立于采集/播放；每个二进制帧只消费它紧邻的控制头。 */
export class RealtimeCallController {
  private value = { ...IDLE_CALL }
  private callId?: string
  private input: { cancelled: boolean } | null = null
  private acknowledgedPart: CallPart | null = null
  private audioStarted = false
  private pending: (CallAudioFrameMeta & { bytes: number }) | null = null
  private sequence = 0
  private heartbeat: ReturnType<typeof setInterval> | null = null
  private timeout?: ReturnType<typeof setTimeout>
  private ready?: { resolve: () => void; reject: (error: Error) => void }
  private queued = 0
  private tail: Promise<void> = Promise.resolve()
  private closed = false
  private lastPong = performance.now()
  constructor(private readonly options: RealtimeCallControllerOptions) {}
  get muted(): boolean {
    return this.value.muted
  }
  snapshot(): RealtimeCallSnapshot {
    return { ...this.value }
  }
  private publish(): void {
    this.options.onSnapshot(this.snapshot())
  }
  current(version: PlaybackVersion): boolean {
    return !this.closed && version.turnSeq === this.value.turnSeq && version.playbackEpoch === this.value.playbackEpoch
  }
  private waitForConnection(ms: number) {
    clearTimeout(this.timeout)
    this.timeout = setTimeout(() => this.fail('通话连接超时'), ms)
  }

  async start(): Promise<void> {
    if (this.value.state !== 'idle') {
      return
    }
    this.value.state = 'connecting'
    const ready = new Promise<void>((resolve, reject) => {
      this.ready = { resolve, reject }
    })
    this.waitForConnection(15000)
    this.publish()

    try {
      await Promise.all([
        Promise.resolve().then(() => (this.closed ? undefined : this.options.transport.connect())),
        ready
      ])
      if (this.closed) {
        return
      }
      this.heartbeat = setInterval(() => {
        if (this.value.connectedAt === null || this.value.state === 'ending') {
          return
        }
        if (performance.now() - this.lastPong > 30000) {
          this.fail('通话连接已中断')
        } else {
          this.send({ type: 'ping' })
        }
      }, 10000)
    } catch (error) {
      if (!this.closed) {
        this.fail('无法建立通话，请重试')
      }
      throw error
    }
  }

  private send(message: Record<string, unknown> | Uint8Array<ArrayBuffer>): void {
    if (this.closed) {
      return
    }
    const recording = message instanceof Uint8Array ? this.input : null
    if (this.queued >= CONTROL_SEND_QUEUE_LIMIT) {
      this.fail('音频传输积压，通话已结束')
      return
    }
    if (recording && this.queued >= AUDIO_SEND_QUEUE_LIMIT) {
      // 服务器静音时撤销未提交的识别。保留控制帧顺序，禁止提交缺音的半句话。
      this.cancelInput()
      this.value.error = '音频传输积压，请重新说一次'
      this.publish()
      this.send({ type: 'mute', muted: true })
      this.send({ type: 'mute', muted: false })
      return
    }
    this.queued++
    const data = message instanceof Uint8Array ? message : JSON.stringify(message)
    this.tail = this.tail.then(async () => {
      try {
        if (!this.closed && !recording?.cancelled) {
          await this.options.transport.send(data)
        }
      } catch {
        this.fail('通话连接已中断')
      } finally {
        this.queued--
      }
    })
  }

  private cancelInput() {
    if (this.input) {
      this.input.cancelled = true
    }
    this.input = null
  }

  beginInputTurn(): void {
    if (this.closed || this.muted || this.value.connectedAt === null || this.value.state === 'ending') {
      return
    }

    this.value.turnSeq++
    this.value.playbackEpoch++
    this.sequence = 0
    this.input = { cancelled: false }
    this.acknowledgedPart = null
    this.value.state = 'listening'
    this.value.error = null
    this.value.part = null
    this.value.transcript = ''
    this.value.assistant = ''
    this.options.onClear()
    this.send({
      type: 'input.start',
      turn_seq: this.value.turnSeq,
      playback_epoch: this.value.playbackEpoch
    })
    this.publish()
  }
  endInputTurn(): void {
    if (this.closed || this.muted || !this.input) {
      return
    }
    this.input = null
    this.value.state = 'thinking'
    this.send({
      type: 'input.end',
      turn_seq: this.value.turnSeq,
      playback_epoch: this.value.playbackEpoch
    })
    if (!this.closed) {
      this.publish()
    }
  }
  sendAudio(frame: ArrayBuffer): void {
    if (this.input && !this.muted && !this.closed) {
      this.send(new Uint8Array(frame))
    }
  }
  mute(muted: boolean): void {
    if (this.closed || this.value.connectedAt === null || this.value.state === 'ending') {
      return
    }
    if (muted) {
      this.cancelInput()
    }
    this.value.muted = muted
    this.send({ type: 'mute', muted })
    this.publish()
  }
  played(meta: CallAudioFrameMeta): void {
    if (this.current(meta)) {
      this.send({
        type: 'audio.played',
        sequence: meta.sequence,
        turn_seq: meta.turnSeq,
        playback_epoch: meta.playbackEpoch
      })
    }
  }
  receivedPart(part: CallPart): void {
    if (this.value.part === part && this.acknowledgedPart !== part && this.current(part.version)) {
      this.acknowledgedPart = part
      this.send({
        type: 'part.received',
        part_id: part.id,
        turn_seq: part.version.turnSeq,
        playback_epoch: part.version.playbackEpoch
      })
    }
  }
  receive(data: string | Uint8Array | ArrayBuffer): void {
    if (this.closed || this.value.state === 'ending') {
      return
    }

    if (typeof data !== 'string') {
      const header = this.pending
      this.pending = null
      if (!header || data.byteLength !== header.bytes) {
        return this.fail('通话音频帧损坏')
      }
      if (this.current(header)) {
        const frame =
          data instanceof ArrayBuffer
            ? data
            : data.buffer instanceof ArrayBuffer && !data.byteOffset && data.buffer.byteLength === data.byteLength
              ? data.buffer
              : data.slice().buffer
        this.options.onAudioFrame(frame, header)
      }
      return
    }
    if (this.pending) {
      return this.fail('通话音频帧损坏')
    }

    let event: unknown
    const invalid = () => this.fail('通话响应格式错误')
    try {
      event = JSON.parse(data)
    } catch {
      return invalid()
    }

    if (
      !isRecord(event) ||
      typeof event.type !== 'string' ||
      !isCount(event.turn_seq) ||
      !isCount(event.playback_epoch) ||
      !isRecord(event.payload) ||
      event.session_id !== this.options.sessionId ||
      typeof event.call_id !== 'string' ||
      !event.call_id ||
      (this.callId && event.call_id !== this.callId)
    ) {
      return invalid()
    }
    this.callId = event.call_id
    const version = { turnSeq: event.turn_seq, playbackEpoch: event.playback_epoch }
    const payload = event.payload

    if (event.type === 'pong') {
      this.lastPong = performance.now()
      return
    }
    if (version.turnSeq > this.value.turnSeq || version.playbackEpoch > this.value.playbackEpoch) {
      return invalid()
    }

    if (event.type === 'audio.chunk') {
      const { byte_length: bytes, sequence } = payload
      if (this.value.connectedAt === null || !validAudioBytes(bytes) || !isCount(sequence)) {
        return invalid()
      }
      // 插话前的控制头仍然拥有紧随的二进制帧，消费后再按代次丢弃。
      this.pending = { ...version, bytes, sequence }
      if (!this.current(version)) {
        return
      }
      if (sequence !== this.sequence + 1) {
        return invalid()
      }
      this.sequence = sequence
      if (this.value.state === 'speaking' && !this.value.part) {
        return
      }
      this.value.state = 'speaking'
      this.value.part = null
      this.publish()
      return
    }
    if (!this.current(version)) {
      return
    }
    if (this.value.connectedAt === null && !event.type.startsWith('session.') && event.type !== 'error') {
      return invalid()
    }

    switch (event.type) {
      case 'session.ringing':
        if (!this.ready || this.value.state !== 'connecting') {
          return invalid()
        }
        // 握手已完成，等待模型判断是否接听。设备就绪的计时从 session.ready 开始。
        clearTimeout(this.timeout)
        this.value.state = 'ringing'
        break
      case 'session.unanswered':
        if (!this.ready) {
          return invalid()
        }
        return this.finish(null, 'unanswered')
      case 'session.ready':
        if (!this.ready) {
          return invalid()
        }
        this.value.state = 'connecting'
        this.waitForConnection(60000)
        this.ready.resolve()
        this.ready = undefined
        break
      case 'session.connected':
        if (!this.audioStarted || this.value.connectedAt !== null) {
          return invalid()
        }
        clearTimeout(this.timeout)
        this.lastPong = performance.now()
        this.value.connectedAt = this.lastPong
        this.value.state = 'listening'
        break
      case 'state':
        if (event.state !== 'listening' && event.state !== 'thinking' && event.state !== 'speaking') {
          return invalid()
        }
        this.value.state = event.state
        break
      case 'transcript.partial':
      case 'transcript.final':
      case 'transcript.assistant':
        if (typeof payload.text !== 'string') {
          return invalid()
        }
        if (event.type === 'transcript.assistant') {
          this.value.assistant = payload.text
        } else {
          this.value.transcript = payload.text
        }
        break
      case 'reply.part': {
        const { bubble, part_id: id } = payload
        if (!isCount(id) || !validReplyBubble(bubble)) {
          return invalid()
        }
        this.value.part = { id, bubble, version }
        break
      }
      case 'error':
        this.value.error = typeof payload.message === 'string' ? payload.message : '本次通话处理失败'
        if (payload.fatal === true) {
          return this.fail(this.value.error)
        }
        break
      default:
        return invalid()
    }
    this.publish()
  }
  fail(message: string): void {
    this.finish(message)
  }
  private finish(
    message: string | null,
    state: 'unanswered' | 'error' | 'stopped' = message ? 'error' : 'stopped'
  ): void {
    if (this.closed) {
      return
    }

    this.closed = true
    clearTimeout(this.timeout)
    this.cancelInput()
    this.pending = null

    if (this.heartbeat) {
      clearInterval(this.heartbeat)
      this.heartbeat = null
    }

    this.ready?.reject(new Error(message ?? 'Call ended'))
    this.ready = undefined
    this.value.state = state
    this.value.error = message
    this.options.onClear()
    this.publish()
    this.options.onEnded()
    void this.options.transport.close().catch(this.options.cleanupError)
  }
  audioReady(): void {
    if (this.closed || this.value.state !== 'connecting' || this.audioStarted || this.ready) {
      return
    }
    this.audioStarted = true
    this.waitForConnection(15000)
    this.send({ type: 'client.ready' })
  }
  stop(graceful = false): void {
    if (graceful && !this.closed && this.value.connectedAt !== null) {
      if (this.value.state === 'ending') {
        return
      }

      this.cancelInput()
      this.send({ type: 'stop' })
      if (this.closed) {
        return
      }
      this.value.state = 'ending'
      this.value.part = null
      this.options.onClear()
      this.publish()
      this.timeout = setTimeout(() => this.finish(null), 5000)

      return
    }

    this.finish(null)
  }
  transportClosed(): void {
    if (this.value.state === 'ending') {
      this.finish(null)
    } else {
      this.fail('通话连接已中断')
    }
  }
}
