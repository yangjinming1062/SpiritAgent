import type { ReactElement, ReactNode } from 'react'
import { useState } from 'react'

import { useAlive, useTask } from './tasks'
import { Notice } from './ui'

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
