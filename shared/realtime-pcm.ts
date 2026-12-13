// 线上是 24 kHz 单声道 PCM16，小端。采集每 20 ms 一帧，单包最多 200 ms。
export const PCM_RATE = 24_000
export const FRAME_MS = 20
export const FRAME_SAMPLES = (PCM_RATE * FRAME_MS) / 1000
export const FRAME_BYTES = FRAME_SAMPLES * 2
export const MAX_PACKET_FRAMES = 200 / FRAME_MS
export const MAX_BUFFERED_BYTES = PCM_RATE * 2 * 2

export function validAudioBytes(bytes: unknown): bytes is number {
  return typeof bytes === 'number' && bytes > 0 && bytes <= MAX_PACKET_FRAMES * FRAME_BYTES && bytes % 2 === 0
}
