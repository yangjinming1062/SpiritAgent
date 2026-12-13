import { FRAME_SAMPLES, PCM_RATE, validAudioBytes } from './realtime-pcm'

// 以独立同源脚本加载，生产 CSP 无需放开 blob: 或内联脚本。
declare const sampleRate: number
declare class AudioWorkletProcessor {
  port: MessagePort
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void

class CallInputProcessor extends AudioWorkletProcessor {
  private frame = new Float32Array(FRAME_SAMPLES)
  private used = 0
  private phase = 0
  private total = 0
  private count = 0
  process(inputs: Float32Array[][]): boolean {
    const samples = inputs[0]?.[0]

    if (!samples) {
      return true
    }

    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i]
      this.total += sample
      this.count++
      this.phase += PCM_RATE

      while (this.phase >= sampleRate) {
        this.phase -= sampleRate
        this.frame[this.used++] = this.count ? this.total / this.count : sample
        this.total = 0
        this.count = 0

        if (this.used === this.frame.length) {
          this.port.postMessage(this.frame.buffer, [this.frame.buffer])
          this.frame = new Float32Array(FRAME_SAMPLES)
          this.used = 0
        }
      }
    }

    return true
  }
}

interface OutputFrame {
  pcm: DataView
  size: number
  sequence: number
  turnSeq: number
  playbackEpoch: number
}

class CallOutputProcessor extends AudioWorkletProcessor {
  private queue: OutputFrame[] = []
  private offset = 0
  private length = 0
  constructor() {
    super()

    this.port.onmessage = (
      event: MessageEvent<{
        type: string
        pcm: ArrayBuffer
        sequence: number
        turnSeq: number
        playbackEpoch: number
      }>
    ) => {
      if (event.data?.type === 'clear') {
        this.queue = []
        this.offset = 0
        this.length = 0

        return
      }

      if (
        event.data?.type !== 'audio' ||
        !(event.data.pcm instanceof ArrayBuffer) ||
        !validAudioBytes(event.data.pcm.byteLength)
      ) {
        this.port.postMessage({ type: 'invalid' })
        return
      }
      const pcm = new DataView(event.data.pcm)
      const size = Math.round(((pcm.byteLength / 2) * sampleRate) / PCM_RATE)
      if (this.length + size > sampleRate * 2) {
        this.queue = []
        this.offset = 0
        this.length = 0
        this.port.postMessage({ type: 'overflow' })

        return
      }

      this.length += size
      this.queue.push({
        pcm,
        size,
        sequence: event.data.sequence,
        turnSeq: event.data.turnSeq,
        playbackEpoch: event.data.playbackEpoch
      })
    }
  }
  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const output = outputs[0]?.[0]

    if (!output) {
      return true
    }

    output.fill(0)
    let written = 0

    while (written < output.length && this.queue.length) {
      const frame = this.queue[0]
      const size = Math.min(output.length - written, frame.size - this.offset)
      const pcm = frame.pcm
      const last = pcm.byteLength - 2
      for (let i = 0; i < size; i++) {
        const pos = (this.offset++ * PCM_RATE) / sampleRate
        const left = Math.floor(pos)
        const from = pcm.getInt16(left * 2, true)
        const to = pcm.getInt16(Math.min(left * 2 + 2, last), true)
        output[written++] = (from + (to - from) * (pos - left)) / 32768
      }
      this.length -= size

      if (this.offset === frame.size) {
        this.queue.shift()
        this.offset = 0
        this.port.postMessage({
          type: 'played',
          sequence: frame.sequence,
          turnSeq: frame.turnSeq,
          playbackEpoch: frame.playbackEpoch
        })
      }
    }

    return true
  }
}
registerProcessor('spiritagent-input', CallInputProcessor)
registerProcessor('spiritagent-output', CallOutputProcessor)
