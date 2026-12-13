import { useRef, useState } from 'react'

import { blobToDataUrl } from '@/shared/lib/blob-data-url'
import { imageUrlForNativeClipboard } from '@/shared/lib/image-clipboard'
import { log } from '@/shared/lib/log'
import { previewBlob } from '@/shared/lib/media-cache'
import { fileApi } from '@/shared/platform/desktop'

import { useAsyncGuard } from './use-async-guard'

type ImageActionName = 'copy' | 'save'

export function useImageActions() {
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<ImageActionName | null>(null)
  const revision = useRef(0)
  const begin = useAsyncGuard()

  const run = async (name: ImageActionName, source: string, defaultName?: string): Promise<void> => {
    const version = ++revision.current
    const live = begin()
    setError(null)
    setCopied(false)

    try {
      // 只有用户明确复制、保存时，才把渲染进程内的 Blob 转成交给主进程的字节。
      const blob = previewBlob(source)
      const url = blob ? await blobToDataUrl(blob) : source

      if (!live()) {
        return
      }

      if (name === 'save') {
        await fileApi().saveImage({ defaultName: defaultName || undefined, url })
      } else {
        const clipboardUrl = await imageUrlForNativeClipboard(url)

        if (live() && version === revision.current) {
          await fileApi().copyImage({ url: clipboardUrl })

          if (live() && version === revision.current) {
            setCopied(true)
          }
        }
      }
    } catch (cause) {
      log.warn('image-actions', `${name} image failed`, cause)

      if (live() && version === revision.current) {
        setError(name)
      }
    }
  }

  return {
    copied,
    error,
    copy: (url: string) => run('copy', url),
    save: (url: string, defaultName?: string) => run('save', url, defaultName)
  }
}
