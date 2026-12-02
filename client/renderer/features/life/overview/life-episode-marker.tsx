import { useEffect, useRef, useState } from 'react'

import { captureAuthScope } from '@/shared/lib/authed-api'
import { accountStorageKey, persistString, registerCompanionStorageKey, storedString } from '@/shared/lib/storage'
import { useStrings } from '@/shared/strings'

const READ_EPISODE_KEY = registerCompanionStorageKey('da.life.readEpisode')

export function LifeEpisodeMarker({ accountId, active, id }: { accountId: string; active: boolean; id: string }) {
  // 各条独立落盘，并行窗口阅读不同经历时不会覆盖彼此。
  const key = `${accountStorageKey(READ_EPISODE_KEY, accountId)}.${id}`
  const [read, setRead] = useState(() => storedString(key) === '1')
  const marker = useRef<HTMLSpanElement>(null)
  const t = useStrings().living.rail

  useEffect(() => {
    if (read) {
      return
    }

    const sync = (): void => setRead(storedString(key) === '1')

    const onStorage = (event: StorageEvent): void => {
      if (event.key === key) {
        sync()
      }
    }

    window.addEventListener('storage', onStorage)
    sync()

    return () => window.removeEventListener('storage', onStorage)
  }, [key, read])

  useEffect(() => {
    const article = marker.current?.closest('article')
    const current = captureAuthScope()

    if (!active || !article || !current) {
      return
    }

    let observing = true

    const observer = new IntersectionObserver(
      entries => {
        if (
          observing &&
          current() &&
          document.visibilityState === 'visible' &&
          document.hasFocus() &&
          entries.some(entry => entry.isIntersecting && entry.intersectionRatio > 0)
        ) {
          persistString(key, '1')
          setRead(true)
        }
      },
      { threshold: [0, 0.01] }
    )

    observer.observe(article)

    return () => {
      observing = false
      observer.disconnect()
    }
  }, [active, key, read])

  return read ? null : <span aria-label={t.unread} className="life-episode-dot" ref={marker} role="img" />
}
