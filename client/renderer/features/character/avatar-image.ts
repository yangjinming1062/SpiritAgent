import { blobToDataUrl } from '@/shared/lib/blob-data-url'
import { log } from '@/shared/lib/log'
import { loadAssetDataUrl } from '@/shared/lib/media-cache'
import { fileApi } from '@/shared/platform/desktop'
import { getStrings } from '@/shared/strings'

export interface PickedImage {
  base64: string
  contentType: string
  previewUrl: string
}

const MAX_IMAGE_BASE64 = 8 * 1024 * 1024
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

export function parseImageDataUrl(dataUrl: string): PickedImage | null {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl)

  if (!match || !IMAGE_TYPES.includes(match[1]) || match[2].length % 4 !== 0) {
    return null
  }

  return { base64: match[2], contentType: match[1], previewUrl: dataUrl }
}

export async function pickAvatarImage(title: string): Promise<{ image: PickedImage } | { error: string } | null> {
  try {
    const [path] = await fileApi().selectPaths({
      title,
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }]
    })

    if (!path) {
      return null
    }

    const image = parseImageDataUrl(await fileApi().readFileDataUrl(path))

    if (!image) {
      return { error: getStrings().common.imagePick.readFailed }
    }

    return image.base64.length > MAX_IMAGE_BASE64 ? { error: getStrings().common.imagePick.tooLarge } : { image }
  } catch (error) {
    log.warn('avatar-image', 'Could not read picked image', error)

    return { error: getStrings().common.imagePick.readFailed }
  }
}

export async function readPickedImageFile(file: File): ReturnType<typeof pickAvatarImage> {
  const t = getStrings().common.imagePick

  if (!IMAGE_TYPES.includes(file.type)) {
    return { error: t.readFailed }
  }

  if (file.size > (MAX_IMAGE_BASE64 * 3) / 4) {
    return { error: t.tooLarge }
  }

  try {
    const image = parseImageDataUrl(await blobToDataUrl(file))

    return image ? { image } : { error: t.readFailed }
  } catch (error) {
    log.warn('avatar-image', 'Could not read image file', error)

    return { error: t.readFailed }
  }
}

export async function resolvePortraitUrl(
  assetUrl: string | null | undefined,
  options?: { cacheOnly?: boolean; preferCache?: boolean; reload?: boolean }
): Promise<string | null> {
  if (!assetUrl) {
    return null
  }

  try {
    return await loadAssetDataUrl({
      ...options,
      url: assetUrl
    })
  } catch (error) {
    log.warn('avatar-image', 'Could not resolve portrait URL', error)

    return null
  }
}
