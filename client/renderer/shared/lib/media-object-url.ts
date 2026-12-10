import type { DesktopMediaBytes } from '@ipc/contracts'

/** 保留输入字节范围，直接交给 Blob 创建快照。调用方负责释放地址。 */
export function createMediaObjectUrl({ bytes, mime }: DesktopMediaBytes): string {
  const { buffer, byteLength, byteOffset } = bytes
  const view = buffer instanceof ArrayBuffer ? new Uint8Array(buffer, byteOffset, byteLength) : new Uint8Array(bytes)

  return URL.createObjectURL(new Blob([view], { type: mime }))
}
