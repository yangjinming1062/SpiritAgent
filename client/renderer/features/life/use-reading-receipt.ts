import { useCallback, useEffect, useRef } from 'react'

import { log } from '@/shared/lib/log'

export function useReadingReceipt({
  scope,
  refreshKey,
  foreground,
  displayedId,
  ready,
  markRead
}: {
  scope: string
  refreshKey: number
  foreground: boolean
  displayedId?: string
  ready: boolean
  markRead: (ids: string[]) => Promise<boolean>
}): () => void {
  // 正文可能先于未读快照显示。每个账户的同一篇只需一次成功回执，失败允许再次点选。
  const receipts = useRef(new Set<string>())

  const confirm = useCallback((): void => {
    const key = `${scope}:${displayedId}`

    if (
      !ready ||
      !foreground ||
      !displayedId ||
      receipts.current.has(key) ||
      document.visibilityState !== 'visible' ||
      !document.hasFocus()
    ) {
      return
    }

    const requests = receipts.current
    requests.add(key)
    void markRead([displayedId]).then(
      confirmed => {
        if (!confirmed) {
          requests.delete(key)
        }
      },
      error => {
        requests.delete(key)
        log.warn('journal', 'Reading receipt failed', error)
      }
    )
  }, [scope, ready, foreground, displayedId, markRead])

  useEffect(confirm, [confirm, refreshKey])

  return confirm
}
