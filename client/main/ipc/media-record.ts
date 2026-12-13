import crypto from 'node:crypto'
import fsp from 'node:fs/promises'

import { trimOldest } from '@runtime'

import { isRecord } from '../../../shared/is-record'
import { atomicWriteFile } from '../shared/utils'

interface AssetMeta {
  etag?: string
  sha256?: string
  key: string
  mime: string
  size: number
}

export const MAX_ASSET_BYTES = 0x7fff_ffff
const HEADER_PREFIX_BYTES = 4
const MAX_HEADER_BYTES = 64 * 1024

export function digestOf(etag?: string | null) {
  return etag?.match(/^"([a-f0-9]{64})"$/i)?.[1]?.toLowerCase()
}

async function readBytes(file: fsp.FileHandle, size: number): Promise<Buffer> {
  // 跨 IPC 的 ArrayBuffer 只含正文，不携带文件头或共享缓冲池中无关的数据。
  const buffer = Buffer.allocUnsafeSlow(size)
  let offset = 0

  while (offset < size) {
    const { bytesRead } = await file.read(buffer, offset, size - offset)

    if (!bytesRead) {
      throw new Error('Truncated asset record')
    }

    offset += bytesRead
  }

  return buffer
}

export interface CachedAsset {
  buffer: Buffer
  mime: string
}

function parseMeta(raw: string, key: string, size: number) {
  const meta: unknown = JSON.parse(raw)

  if (
    !isRecord(meta) ||
    meta.key !== key ||
    !size ||
    meta.size !== size ||
    typeof meta.mime !== 'string' ||
    !meta.mime ||
    (meta.etag !== undefined && typeof meta.etag !== 'string')
  ) {
    return null
  }

  const sha256 = digestOf(meta.etag) ?? meta.sha256

  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) {
    return null
  }

  return { mime: meta.mime, etag: meta.etag, sha256 }
}

export function createMediaRecords() {
  const verified = new Map<string, string>()

  async function read(filename: string, key: string) {
    try {
      const file = await fsp.open(filename, 'r')

      try {
        const [stat, prefix] = await Promise.all([file.stat({ bigint: true }), readBytes(file, HEADER_PREFIX_BYTES)])
        const headerSize = prefix.readUInt32BE()
        const size = Number(stat.size) - headerSize - HEADER_PREFIX_BYTES

        if (!stat.isFile() || headerSize > MAX_HEADER_BYTES || size <= 0 || size > MAX_ASSET_BYTES) {
          throw new Error('Invalid asset record size')
        }

        const header = await readBytes(file, headerSize)
        const meta = parseMeta(header.toString('utf8'), key, size)

        if (!meta) {
          throw new Error('Invalid metadata')
        }

        const buffer = await readBytes(file, size)
        const stamp = [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')

        if (verified.get(filename) !== stamp) {
          if (crypto.hash('sha256', buffer) !== meta.sha256) {
            throw new Error('Cached asset checksum mismatch')
          }

          verified.set(filename, stamp)
          trimOldest(verified, 256)
        }

        return { asset: { buffer, mime: meta.mime }, etag: meta.etag, sha256: meta.sha256 }
      } finally {
        await file.close()
      }
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') {
        return null
      }

      const reason =
        error instanceof SyntaxError
          ? 'Invalid header'
          : isRecord(error) && error.code
            ? error.code
            : error instanceof Error
              ? error.message
              : 'Read failed'

      console.warn('[media-cache] Unreadable asset record:', key, reason)

      return null
    }
  }

  async function write(
    filename: string,
    key: string,
    { buffer, mime }: CachedAsset,
    current: () => boolean,
    headers?: Headers
  ) {
    const etag = headers?.get('etag') || undefined

    const sha256 = digestOf(etag)
      ? undefined
      : (headers?.get('x-content-sha256')?.toLowerCase() ?? crypto.hash('sha256', buffer))

    const meta: AssetMeta = { etag, sha256, key, mime, size: buffer.byteLength }
    const header = Buffer.from(JSON.stringify(meta))

    if (!buffer.byteLength || buffer.byteLength > MAX_ASSET_BYTES || header.byteLength > MAX_HEADER_BYTES) {
      throw new Error('Invalid asset size')
    }

    const prefix = Buffer.allocUnsafe(HEADER_PREFIX_BYTES)
    prefix.writeUInt32BE(header.byteLength)

    // 一次重命名发布头与正文，分块写入避免复制整段媒体。
    return atomicWriteFile(filename, [prefix, header, buffer], current)
  }

  return { read, write, clear: () => verified.clear() }
}
