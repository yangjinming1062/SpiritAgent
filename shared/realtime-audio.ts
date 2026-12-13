import type { CallAudioFrameMeta, RealtimeCallController } from './realtime-call'
import { FRAME_BYTES, FRAME_MS, FRAME_SAMPLES, MAX_PACKET_FRAMES } from './realtime-pcm'
import workletUrl from './realtime-worklet.ts?worker&url'
import { isCount } from './validation'

// 每 100 ms 批量发送，降低跨进程队列的压力。
const SEND_FRAMES = 100 / FRAME_MS
// 结束判定：静音达标即收口；句末标点已明确时提前收口，最长发言沿用协议上限。
const TURN_END_SILENCE_MS = 450
const TURN_END_EARLY_SILENCE_MS = 250
const MAX_UTTERANCE_MS = 55000
const SENTENCE_END = /[。！？!?]$/

export interface CallLevels {
  microphone: number
  playback: number
}

/** 单一通话的音频设备，异步授权完成前结束也会回收迟到的音轨。 */
export class RealtimeAudioBridge {
  private context: AudioContext | null = null
  private stream: MediaStream | null = null
  private input: AudioWorkletNode | null = null
  private output: AudioWorkletNode | null = null
  private source: MediaStreamAudioSourceNode | null = null
  private sink: GainNode | null = null
  private revision = 0
  private analyser: AnalyserNode | null = null
  private meterSamples = new Float32Array(256)
  private microphone = 0
  private started = false
  private speaking = false
  private voicedMs = 0
  private quietMs = 0
  private speakingMs = 0
  private noiseFloor = 0.008
  private frames: Float32Array[] = []
  private acknowledgements = new Set<ReturnType<typeof setTimeout>>()
  constructor(private readonly controller: RealtimeCallController) {}

  async unlockOutput(): Promise<void> {
    const context = this.context ?? new AudioContext()
    this.context = context
    if (context.state !== 'running') {
      await context.resume()
    }
  }

  async start(): Promise<void> {
    const revision = ++this.revision
    const fail = (message: string) => {
      if (revision === this.revision) {
        this.controller.fail(message)
      }
    }

    try {
      await this.unlockOutput()
      const context = this.context
      if (!context || revision !== this.revision) {
        return
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      })

      if (revision !== this.revision) {
        stream.getTracks().forEach(track => track.stop())

        return
      }

      this.stream = stream

      for (const track of stream.getTracks()) {
        track.addEventListener('ended', () => fail('麦克风已断开'), { once: true })
      }

      await context.audioWorklet.addModule(workletUrl)

      if (revision !== this.revision) {
        return
      }

      this.source = context.createMediaStreamSource(stream)
      this.input = new AudioWorkletNode(context, 'spiritagent-input')
      this.output = new AudioWorkletNode(context, 'spiritagent-output', {
        outputChannelCount: [1]
      })
      this.input.port.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (revision !== this.revision) {
          return
        }
        if (!(data instanceof ArrayBuffer) || data.byteLength !== FRAME_SAMPLES * Float32Array.BYTES_PER_ELEMENT) {
          fail('麦克风音频帧损坏')
          return
        }
        this.capture(new Float32Array(data))
      }

      this.output.port.onmessage = (event: MessageEvent<CallAudioFrameMeta & { type: string }>) => {
        if (revision !== this.revision) {
          return
        }

        const frame = event.data
        if (frame?.type === 'overflow') {
          fail('音频播放积压，通话已结束')

          return
        }

        if (
          frame?.type !== 'played' ||
          !isCount(frame.sequence) ||
          !frame.sequence ||
          !isCount(frame.turnSeq) ||
          !isCount(frame.playbackEpoch)
        ) {
          fail('音频播放回执无效')
          return
        }
        if (!this.controller.current(frame)) {
          return
        }

        // worklet 回执在渲染块结束时产生，再等输出设备排队时延。
        const timer = setTimeout(
          () => {
            this.acknowledgements.delete(timer)

            if (revision === this.revision) {
              this.controller.played(frame)
            }
          },
          Math.max(0, (context.baseLatency + (context.outputLatency || 0)) * 1000) + 10
        )

        this.acknowledgements.add(timer)
      }

      this.input.addEventListener('processorerror', () => fail('音频采集失败'))
      this.output.addEventListener('processorerror', () => fail('音频播放失败'))
      this.source.connect(this.input)
      // 采集节点需要接入渲染图才能持续运行，但不能把麦克风送回扬声器。
      this.sink = context.createGain()
      this.sink.gain.value = 0
      this.input.connect(this.sink)
      this.sink.connect(context.destination)
      this.analyser = context.createAnalyser()
      this.analyser.fftSize = this.meterSamples.length
      this.output.connect(this.analyser)
      this.analyser.connect(context.destination)
      this.started = true
    } catch (error) {
      if (revision === this.revision) {
        await this.stop()
      }
      throw error
    }
  }
  enqueueAudio(frame: ArrayBuffer, meta: CallAudioFrameMeta): void {
    if (!this.output || !this.controller.current(meta)) {
      return
    }

    this.output.port.postMessage({ type: 'audio', ...meta, pcm: frame }, [frame])
  }
  levels(): CallLevels {
    let energy = 0
    if (this.analyser) {
      this.analyser.getFloatTimeDomainData(this.meterSamples)
      for (const value of this.meterSamples) {
        energy += value * value
      }
    }

    const state = this.controller.snapshot().state

    return {
      microphone: this.microphone,
      playback: state === 'speaking' ? Math.sqrt(energy / this.meterSamples.length) : 0
    }
  }
  clearOutput(): void {
    this.output?.port.postMessage({ type: 'clear' })
    this.acknowledgements.forEach(timer => clearTimeout(timer))
    this.acknowledgements.clear()
  }
  mute(muted: boolean): void {
    this.stream?.getAudioTracks().forEach(track => {
      track.enabled = !muted
    })
    this.resetCapture()
    this.controller.mute(muted)
  }
  private resetCapture() {
    this.speaking = false
    this.frames.length = 0
    this.voicedMs = 0
    this.quietMs = 0
    this.noiseFloor = 0.008
    this.microphone = 0
  }
  async stop(): Promise<void> {
    ++this.revision
    this.started = false
    this.clearOutput()
    this.input?.port.close()
    this.output?.port.close()
    this.source?.disconnect()
    this.input?.disconnect()
    this.output?.disconnect()
    this.sink?.disconnect()
    this.analyser?.disconnect()
    this.analyser = null
    this.resetCapture()
    this.stream?.getTracks().forEach(track => track.stop())
    this.stream = null
    this.source = null
    this.input = null
    this.output = null
    this.sink = null
    const context = this.context
    this.context = null

    if (context && context.state !== 'closed') {
      await context.close()
    }
  }

  // 采集固定 20 ms 一帧。合并与量化一次完成，预录段按协议最大长度分包。
  private flushAudio(): void {
    const frames = this.frames
    for (let first = 0; first < frames.length; first += MAX_PACKET_FRAMES) {
      const end = Math.min(first + MAX_PACKET_FRAMES, frames.length)
      const pcm = new ArrayBuffer((end - first) * FRAME_BYTES)
      const view = new DataView(pcm)
      let offset = 0
      for (let i = first; i < end; i++) {
        const samples = frames[i]
        for (let j = 0; j < FRAME_SAMPLES; j++) {
          view.setInt16(offset, Math.round(Math.max(-1, Math.min(1, samples[j])) * 32767), true)
          offset += 2
        }
      }
      this.controller.sendAudio(pcm)
    }
    this.frames.length = 0
  }

  private capture(samples: Float32Array): void {
    const { connectedAt, state } = this.controller.snapshot()
    if (!this.started || this.controller.muted || connectedAt === null || state === 'ending') {
      return
    }

    let energy = 0

    for (let i = 0; i < samples.length; i++) {
      energy += samples[i] * samples[i]
    }

    if (!Number.isFinite(energy)) {
      this.controller.fail('麦克风音频帧损坏')
      return
    }
    const level = Math.sqrt(energy / FRAME_SAMPLES)
    this.microphone = level
    const threshold = Math.min(0.05, Math.max(0.018, this.noiseFloor * 2.8))
    const voiced = level >= (this.speaking ? Math.max(0.012, threshold * 0.65) : threshold)

    if (!this.speaking) {
      if (!voiced) {
        // 只在门控关闭时跟踪本机噪声底：阈值下限挡住键盘声与低回声，自适应部分适应安静房间。
        this.noiseFloor = Math.min(0.04, this.noiseFloor * 0.96 + level * 0.04)
      }

      this.frames.push(samples)

      if (this.frames.length > 15) {
        this.frames.shift()
      }

      this.voicedMs = voiced ? this.voicedMs + FRAME_MS : 0

      if (this.voicedMs < 160) {
        return
      }

      this.speaking = true
      this.speakingMs = 0
      this.quietMs = 0
      this.controller.beginInputTurn()

      this.flushAudio()
      return
    }

    this.frames.push(samples)
    if (this.frames.length >= SEND_FRAMES) {
      this.flushAudio()
    }
    this.speakingMs += FRAME_MS
    this.quietMs = voiced ? 0 : this.quietMs + FRAME_MS

    const sentenceClosed =
      this.quietMs >= TURN_END_EARLY_SILENCE_MS && SENTENCE_END.test(this.controller.snapshot().transcript.trim())

    if (this.quietMs >= TURN_END_SILENCE_MS || sentenceClosed || this.speakingMs >= MAX_UTTERANCE_MS) {
      this.speaking = false
      this.voicedMs = 0
      this.flushAudio()
      this.controller.endInputTurn()
    }
  }
}
