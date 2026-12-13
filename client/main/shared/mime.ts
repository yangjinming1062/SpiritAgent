import path from 'node:path'

const MEDIA_MIME_TYPES: Record<string, string> = {
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.jxl': 'image/jxl',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.avi': 'video/x-msvideo',
  '.bmp': 'image/bmp',
  '.flac': 'audio/flac',
  '.gif': 'image/gif',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.m4a': 'audio/mp4',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg; codecs=opus',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.webp': 'image/webp'
}

export function mimeTypeForPath(filePath: string): string {
  const ext = path.extname(filePath || '').toLowerCase()

  return MEDIA_MIME_TYPES[ext] || 'application/octet-stream'
}

const imageExtension = new Map(
  Object.entries(MEDIA_MIME_TYPES)
    .filter(([, mime]) => mime.startsWith('image/'))
    .map(([ext, mime]) => [mime, ext])
)

export function extensionForMimeType(mimeType: string) {
  return imageExtension.get(mimeType.split(';', 1)[0].trim().toLowerCase()) ?? ''
}

export function dataUrlFromBuffer(buffer: Buffer | Uint8Array, mimeType: string): string {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)

  return `data:${mimeType};base64,${buf.toString('base64')}`
}

// 支持参数化媒体类型（如 audio/webm;codecs=opus）。Buffer.from 默认忽略损坏字符。
export function parseDataUrl(raw: string) {
  const comma = raw.indexOf(',')

  if (!raw.startsWith('data:') || comma < 0 || comma === raw.length - 1) {
    throw new Error('Invalid data URL')
  }

  const header = raw.slice(5, comma)
  const mime = header.split(';', 1)[0].trim().toLowerCase() || 'application/octet-stream'
  const payload = raw.slice(comma + 1)

  if (!/;base64$/i.test(header)) {
    return { data: Buffer.from(decodeURIComponent(payload)), mime }
  }

  if (payload.length % 4 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(payload)) {
    throw new Error('Invalid base64 data')
  }

  return { data: Buffer.from(payload, 'base64'), mime }
}
