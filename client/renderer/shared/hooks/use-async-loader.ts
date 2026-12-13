import { useEffect, useReducer, useState } from 'react'

import { useAsyncGuard } from './use-async-guard'
import { useLatestRef } from './use-latest-ref'

export function useAsyncLoader<T>(load: (() => Promise<T>) | null) {
  const [data, setData] = useState<T | null>(null)
  const [isLoading, setIsLoading] = useState(!!load)
  const [error, setError] = useState<unknown>(null)
  const [version, reload] = useReducer(n => n + 1, 0)
  const latest = useLatestRef(load)
  const enabled = !!load
  const begin = useAsyncGuard()

  useEffect(() => {
    const request = latest.current
    setIsLoading(enabled)
    setError(null)

    if (!request) {
      setData(null)

      return
    }

    let cancelled = false
    const live = begin()
    const current = () => !cancelled && live()

    void Promise.resolve().then(async () => {
      if (!current()) {
        return
      }

      try {
        const value = await request()

        if (current()) {
          setData(value)
        }
      } catch (error) {
        if (current()) {
          setError(error)
        }
      } finally {
        if (current()) {
          setIsLoading(false)
        }
      }
    })

    return () => {
      cancelled = true
    }
  }, [begin, enabled, latest, version])

  return { data, isLoading, error, reload, setData }
}
