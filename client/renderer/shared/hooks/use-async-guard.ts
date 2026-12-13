import { useCallback, useLayoutEffect, useRef } from 'react'

import { currentClearEpoch } from '@/shared/lib/storage'

// 组件重挂载或账户清理后，原请求失去回写资格。
export function useAsyncGuard(): () => () => boolean {
  const mount = useRef<object | null>({})

  useLayoutEffect(() => {
    mount.current ??= {}

    return () => {
      mount.current = null
    }
  }, [])

  return useCallback(() => {
    const owner = mount.current
    const epoch = currentClearEpoch()

    return () => owner !== null && mount.current === owner && epoch === currentClearEpoch()
  }, [])
}
