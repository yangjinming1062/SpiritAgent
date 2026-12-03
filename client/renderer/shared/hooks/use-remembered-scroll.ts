import { type RefCallback, useCallback } from 'react'

import { currentClearEpoch, registerStorageClearHandler } from '@/shared/lib/storage'

const positions = new Map<string, number>()

registerStorageClearHandler(() => positions.clear())

/** 列表离页后按账户会话恢复位置。数据就绪时才接管滚动，避免空壳把位置归零。 */
export function useRememberedScroll(key: string, ready: boolean): RefCallback<HTMLDivElement> {
  return useCallback(
    (node: HTMLDivElement | null) => {
      if (!node || !ready) {
        return
      }

      const epoch = currentClearEpoch()
      node.scrollTop = positions.get(key) ?? 0

      const save = (): void => {
        if (currentClearEpoch() === epoch) {
          positions.set(key, node.scrollTop)
        }
      }

      node.addEventListener('scroll', save, { passive: true })

      return () => node.removeEventListener('scroll', save)
    },
    [key, ready]
  )
}
