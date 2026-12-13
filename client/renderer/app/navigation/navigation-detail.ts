import { useStore } from '@nanostores/react'
import type { Dispatch, SetStateAction } from 'react'
import { useLayoutEffect, useRef, useState } from 'react'

import { $appNavigationRevision, $appNavigationTarget } from '@/app/navigation/app-navigation'
import type { AppNavigationTarget } from '@ipc/contracts'

// 非本页导航返回 undefined，保留仍挂载的详情，避免切页时闪回列表。
export function useNavigationDetail<T>(
  select: (target: AppNavigationTarget) => T | undefined,
  fallback: T
): [T, Dispatch<SetStateAction<T>>] {
  const target = useStore($appNavigationTarget)
  const revision = useStore($appNavigationRevision)
  const [detail, setDetail] = useState<T>(() => select(target) ?? fallback)
  const consumedRevision = useRef(-1)

  useLayoutEffect(() => {
    if (consumedRevision.current === revision) {
      return
    }

    consumedRevision.current = revision
    const next = select(target)

    if (next !== undefined) {
      setDetail(next)
    }
  }, [revision, select, target])

  return [detail, setDetail]
}
