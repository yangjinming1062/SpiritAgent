import { useCallback, useEffect, useRef, useState } from 'react'

import { deepEqual } from '@/shared/lib/deep-equal'
import { currentClearEpoch } from '@/shared/lib/storage'

import { useLatestRef } from './use-latest-ref'

export type AutoSaveStatus = 'idle' | 'saving' | 'saved' | 'error'

interface UseAutoSaveOptions<T> {
  dirty?: boolean
  onError?: (error: unknown) => void
  onSave: (value: T) => Promise<void>
  value: T | null
}

// 只保留正在写入和下一次写入。请求在途时，改回原值也需要再提交。
export function useAutoSave<T>({ dirty = true, value, onSave, onError }: UseAutoSaveOptions<T>) {
  const [status, setStatus] = useState<AutoSaveStatus>('idle')
  const callbacks = useLatestRef({ onSave, onError })

  const state = useRef<{
    epoch: number
    mounted: boolean
    timer?: ReturnType<typeof setTimeout>
    active?: { value: T }
    next?: { value: T }
  }>({ epoch: currentClearEpoch(), mounted: true })

  const flush = useCallback(async () => {
    const queue = state.current

    if (queue.active) {
      return
    }

    while (queue.next && queue.epoch === currentClearEpoch()) {
      const job = queue.next
      queue.next = undefined
      queue.active = job
      clearTimeout(queue.timer)
      queue.timer = undefined

      if (queue.mounted) {
        setStatus('saving')
      }

      try {
        await callbacks.current.onSave(job.value)

        if (queue.mounted && queue.epoch === currentClearEpoch() && !queue.next) {
          setStatus('saved')
        }
      } catch (error) {
        if (queue.epoch === currentClearEpoch() && !queue.next) {
          queue.next = job

          if (queue.mounted) {
            setStatus('error')
          }

          callbacks.current.onError?.(error)

          return
        }
      } finally {
        queue.active = undefined
      }
    }
  }, [callbacks])

  useEffect(() => {
    const queue = state.current
    clearTimeout(queue.timer)
    queue.timer = undefined

    if (queue.epoch !== currentClearEpoch()) {
      return
    }

    if (value === null || (queue.active ? deepEqual(value, queue.active.value) : !dirty)) {
      if (queue.next && !queue.active) {
        setStatus('idle')
      }

      queue.next = undefined

      return
    }

    setStatus('saving')
    queue.next = { value }
    queue.timer = setTimeout(() => void flush(), 350)
  }, [dirty, value, flush])

  useEffect(() => {
    const queue = state.current
    queue.mounted = true

    return () => {
      queue.mounted = false

      // 离开时只提交还在防抖期内的编辑，失败的写入须显式重试。
      if (queue.timer !== undefined) {
        void flush()
      }
    }
  }, [flush])

  return { status, retry: () => void flush() }
}
