import { IconCopy, IconDownload, IconPhotoPlus, IconZoomIn } from '@tabler/icons-react'
import type { ReactElement, ReactNode } from 'react'
import { useRef, useState } from 'react'

import { copyText, readReferenceImageUrl } from './browser'
import { useAlive } from './tasks'

export interface DrawingReference {
  label: string
  url: string
}

export type DrawingCopyStatus = 'copied' | 'manual' | null

export interface DrawingGuide {
  prompt: string
  references: DrawingReference[]
}

export const drawingReferenceLabels = {
  appearance: '形象参考图',
  avatar: '伙伴头像',
  fullbody: '伙伴全身形象'
}

export async function loadDrawingReferences(
  references: readonly { role: keyof typeof drawingReferenceLabels; url: string | null }[]
): Promise<DrawingReference[]> {
  return Promise.all(
    references.flatMap(({ role, url }) =>
      url
        ? [
            readReferenceImageUrl(url)
              .catch(() => url)
              .then(source => ({ label: drawingReferenceLabels[role], url: source }))
          ]
        : []
    )
  )
}

export function DrawingInstructions({
  guide,
  copyStatus,
  onCopyStatus,
  preparing = false,
  disabled = false,
  onPrepare,
  copyLabel = '复制绘图说明',
  beforeCopy,
  onPick,
  pickLabel = '画好了，选择图片'
}: {
  guide: DrawingGuide | null
  copyStatus: DrawingCopyStatus
  onCopyStatus: (status: DrawingCopyStatus) => void
  preparing?: boolean
  disabled?: boolean
  onPrepare?: () => void
  copyLabel?: string
  beforeCopy?: ReactNode
  onPick?: () => void
  pickLabel?: string
}): ReactElement {
  const alive = useAlive()
  const [viewText, setViewText] = useState(false)

  const copy = async (prompt: string): Promise<void> => {
    let status: DrawingCopyStatus
    try {
      await copyText(prompt)
      status = 'copied'
    } catch {
      status = 'manual'
    }
    if (alive()) {
      onCopyStatus(status)
    }
  }

  return (
    <div className="drawing-instructions">
      {beforeCopy}
      <div className="drawing-instructions-actions">
        <button
          disabled={disabled || preparing || (!guide && !onPrepare)}
          onClick={() => (guide ? void copy(guide.prompt) : onPrepare?.())}
          type="button"
        >
          <IconCopy aria-hidden size={18} />
          {preparing ? '正在准备说明…' : copyLabel}
        </button>
        {onPick ? (
          <button disabled={disabled} onClick={onPick} type="button">
            <IconPhotoPlus aria-hidden size={18} />
            {pickLabel}
          </button>
        ) : null}
      </div>
      {copyStatus ? (
        <p className="asset-copy-status" role="status">
          {copyStatus === 'copied' ? '已复制，粘贴到你使用的绘图工具。' : '无法自动复制，可长按下方说明手动复制。'}
        </p>
      ) : null}
      {guide?.references.length ? (
        <ul className="drawing-references">
          {guide.references.map(reference => (
            <li key={reference.label}>
              <DrawingReferencePhoto reference={reference} />
              <div>
                <strong>{reference.label}</strong>
                <a
                  aria-label={`保存参考图 · ${reference.label}`}
                  className="drawing-reference-save"
                  download={reference.label}
                  href={reference.url}
                >
                  <IconDownload aria-hidden size={17} />
                  保存参考图
                </a>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {guide ? (
        <>
          {copyStatus !== 'manual' ? (
            <button
              aria-expanded={viewText}
              className="text-button"
              onClick={() => setViewText(previous => !previous)}
              type="button"
            >
              {viewText ? '收起全文' : '查看全文'}
            </button>
          ) : null}
          {viewText || copyStatus === 'manual' ? <p className="prompt-copy">{guide.prompt}</p> : null}
        </>
      ) : null}
    </div>
  )
}

function DrawingReferencePhoto({ reference }: { reference: DrawingReference }): ReactElement {
  const dialog = useRef<HTMLDialogElement>(null)
  const [open, setOpen] = useState(false)

  return (
    <>
      <button
        aria-label={`查看${reference.label}大图`}
        className="drawing-reference-preview"
        onClick={() => {
          dialog.current?.showModal()
          setOpen(true)
        }}
        type="button"
      >
        <img alt="" loading="lazy" src={reference.url} />
        <IconZoomIn aria-hidden size={14} />
      </button>
      <dialog aria-label={reference.label} className="life-media-dialog" onClose={() => setOpen(false)} ref={dialog}>
        {open ? <img alt={reference.label} src={reference.url} /> : null}
        <button onClick={() => dialog.current?.close()} type="button">
          关闭图片
        </button>
      </dialog>
    </>
  )
}
