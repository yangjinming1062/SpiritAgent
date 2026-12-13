import type { DesktopMediaBytes } from '@ipc/contracts'

// 保留视图的字节范围，避免连带拷贝底层缓冲区的其他数据。
export function mediaBlob({ bytes, mime }: DesktopMediaBytes): Blob {
  const { buffer, byteLength, byteOffset } = bytes
  const view = buffer instanceof ArrayBuffer ? new Uint8Array(buffer, byteOffset, byteLength) : new Uint8Array(bytes)

  return new Blob([view], { type: mime })
}
