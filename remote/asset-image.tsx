import type { ReactElement, RefObject } from 'react'
import { useRef } from 'react'

import { readImage } from './browser'
import { usePageState } from './page-state'
import { useAlive, useTask } from './tasks'
import { FileInput, Notice } from './ui'

export function useAssetImage(slot: string) {
  const [image, setImage] = usePageState<Awaited<ReturnType<typeof readImage>> | null>(slot, null, false)
  const input = useRef<HTMLInputElement>(null)
  const alive = useAlive()
  const { busy, error, run } = useTask()

  return {
    image,
    input,
    busy,
    error,
    clear: () => setImage(null),
    pick: () => input.current?.click(),
    read: (file: File | undefined, onSelected?: () => void) => {
      if (!file) {
        return
      }
      void run(async () => {
        const selected = await readImage(file)
        const preview = new Image()
        preview.src = selected.url
        try {
          await preview.decode()
        } catch {
          throw new Error('无法预览这张图片，请换一张。')
        }
        if (alive()) {
          setImage(selected)
          onSelected?.()
        }
      })
    }
  }
}

export function AssetImageInput({
  picker,
  onSelected
}: {
  picker: ReturnType<typeof useAssetImage>
  onSelected?: () => void
}): ReactElement {
  return <FileInput onFiles={([file]) => picker.read(file, onSelected)} ref={picker.input} />
}

export function AssetImagePreview({
  image,
  hint,
  disabled,
  onReplace,
  heading
}: {
  image: string
  hint: string
  disabled: boolean
  onReplace: () => void
  heading?: RefObject<HTMLHeadingElement | null>
}): ReactElement {
  return (
    <section className="asset-upload-preview">
      <h2 ref={heading} tabIndex={-1}>
        预览已有图片
      </h2>
      <div className="asset-upload-image">
        <img alt="准备上传的图片" src={image} />
      </div>
      <div className="asset-upload-caption">
        <p className="muted">{hint}</p>
        <button disabled={disabled} onClick={onReplace} type="button">
          换一张
        </button>
      </div>
    </section>
  )
}

export function AssetImageError({ error }: { error: string }): ReactElement | null {
  return error ? <Notice>{error}</Notice> : null
}
