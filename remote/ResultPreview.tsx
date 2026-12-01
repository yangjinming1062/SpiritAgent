import type { ReactElement, ReactNode } from 'react'
import { useState } from 'react'

import type { RemoteApi } from './api'
import { useAlive, useTask } from './tasks'
import { Media, Notice } from './ui'

export function ResultPreview({ label, load }: { label: string; load: () => Promise<ReactNode> }): ReactElement {
  const [preview, setPreview] = useState<ReactNode>(null)
  const [open, setOpen] = useState(false)
  const alive = useAlive()
  const { busy, error, run } = useTask()

  const refresh = (): Promise<void> =>
    run(async () => {
      const result = await load()
      if (alive()) {
        setPreview(result)
      }
    })

  return (
    <details
      className="life-notes"
      onToggle={event => {
        const next = event.currentTarget.open
        setOpen(next)
        if (next && !preview && !busy) {
          void refresh()
        }
      }}
    >
      <summary>{label}</summary>
      {open && preview}
      {open && busy && <p role="status">正在加载…</p>}
      {open && error && (
        <Notice>
          {error}
          <button disabled={busy} onClick={() => void refresh()} type="button">
            重试
          </button>
        </Notice>
      )}
    </details>
  )
}

export function VisualVersionPreview({
  api,
  id,
  label,
  versionId
}: {
  api: RemoteApi
  id: string
  label: string
  versionId: string
}): ReactElement {
  return (
    <ResultPreview
      key={versionId}
      label={label}
      load={async () => {
        const item = await api.invoke('companion_visuals.get_visual_version', {
          path: { visual_id: id, version_id: versionId }
        })
        return (
          <>
            {item.title && <strong>{item.title}</strong>}
            <p className="muted">第 {item.version} 版</p>
            <Media type={item.media_kind} url={item.media_url} />
          </>
        )
      }}
    />
  )
}
