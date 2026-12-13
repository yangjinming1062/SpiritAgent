import { log } from '@/shared/lib/log'
import { getStrings } from '@/shared/strings'
import { retryLocalIpc } from '@runtime'

import { dismissNotification, notify } from './notifications'

interface WindowStateSource<T> {
  getState: () => Promise<T>
  onChanged: (receive: (state: T) => void) => () => void
  current?: () => boolean
}

// 窗口先订阅再读初值。有效广播取代在途查询，失联后在下一次聚焦时补读。
export function watchWindowState<T>(
  source: WindowStateSource<T>,
  apply: (state: T) => void,
  failure = () => getStrings().common.pageRestoreFailed
) {
  let status: 'missing' | 'reading' | 'ready' | 'stopped' = 'missing'
  let generation = 0
  let issue: string | undefined
  const live = () => status !== 'stopped' && (source.current?.() ?? true)

  function accept(state: T) {
    apply(state)
    status = 'ready'
    dismissNotification(issue)
    issue = undefined
  }

  function refresh() {
    if (status !== 'missing' || !live()) {
      return
    }

    status = 'reading'
    const read = ++generation
    const current = () => live() && read === generation && status === 'reading'
    let attempt = 0

    void retryLocalIpc(async () => {
      const id = ++attempt
      const state = await source.getState()

      if (id === attempt && current()) {
        accept(state)
      }
    }, current).catch(error => {
      if (current()) {
        status = 'missing'
        log.warn('window-state', 'Could not read state', error)
        issue = notify(
          {
            kind: 'error',
            message: failure(),
            action: { label: getStrings().common.retry, onClick: refresh }
          },
          issue
        )
      }
    })
  }

  const stop = source.onChanged(state => {
    if (!live()) {
      return
    }

    try {
      accept(state)
    } catch (error) {
      if (status !== 'reading') {
        log.warn('window-state', 'Invalid state', error)
        status = 'missing'
        refresh()
      }
    }
  })

  window.addEventListener('focus', refresh)
  refresh()

  return () => {
    status = 'stopped'
    window.removeEventListener('focus', refresh)
    stop()
    dismissNotification(issue)
  }
}
