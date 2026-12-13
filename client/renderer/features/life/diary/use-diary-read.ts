import { useEffect, useReducer, useRef, useState } from 'react'

import { $surfaceScreenLocked } from '@/shared/store/surfaces'

import { markDiaryRead } from './store'

// 窄窗下日历可能占满首屏，只有正文真正进入阅读区才标为已读。
export function useDiaryRead(session: string | null, id: string | undefined, foreground: boolean) {
  const body = useRef<HTMLParagraphElement>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [attempt, retry] = useReducer(n => n + 1, 0)
  const pending = useRef(new Map<string, Promise<boolean>>())
  const key = session && id ? `${session}:${id}` : null

  useEffect(() => {
    const article = body.current

    if (!foreground || !key || !id || !article) {
      return
    }

    let active = true

    const observer = new IntersectionObserver(([entry]) => {
      if (
        !active ||
        !entry?.isIntersecting ||
        entry.intersectionRect.height <= 0 ||
        !article.isConnected ||
        document.visibilityState !== 'visible' ||
        !document.hasFocus() ||
        $surfaceScreenLocked.get()
      ) {
        return
      }

      observer.disconnect()
      setFailure(null)
      const receipts = pending.current
      const read = receipts.get(key) ?? markDiaryRead([id])
      receipts.set(key, read)
      void read.then(confirmed => {
        receipts.delete(key)

        if (active && !confirmed) {
          setFailure(key)
        }
      })
    })

    observer.observe(article)

    return () => {
      active = false
      observer.disconnect()
    }
  }, [foreground, id, key, attempt])

  return { body, failed: !!key && failure === key, retry }
}
