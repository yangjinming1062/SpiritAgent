import { useEffect, useReducer } from 'react'

import { captureAuthScope } from '@/shared/lib/authed-api'
import { $gatewayState, $resourceChange, type ResourceChange } from '@/shared/store/gateway'

import { useLatestRef } from './use-latest-ref'

export function useReconnectReload() {
  const [reloadKey, reload] = useReducer(key => key + 1, 0)
  useEffect(
    () =>
      $gatewayState.listen(state => {
        if (state === 'open') {
          reload()
        }
      }),
    []
  )

  return { reloadKey, reload }
}

// 只接收网关已核对账户的通知。批量重放合并为一次读取，断线后补查。
export function useResourceRefresh(type: ResourceChange['type'], id: string | null, reload: () => void) {
  const latest = useLatestRef(reload)
  useEffect(() => {
    const current = captureAuthScope()
    let pending: ReturnType<typeof setTimeout> | undefined

    const refresh = () => {
      pending ??= setTimeout(() => {
        pending = undefined

        if (current?.()) {
          latest.current()
        }
      }, 0)
    }

    const off = $resourceChange.listen(event => {
      if (event?.type !== type) {
        return
      }

      const key = event.type === 'memory.changed' ? event.payload.system_preset_id : event.payload.job_id

      if (id === null || id === key) {
        refresh()
      }
    })

    const offConnection = $gatewayState.listen(state => {
      if (state === 'open') {
        refresh()
      }
    })

    return () => {
      clearTimeout(pending)
      off()
      offConnection()
    }
  }, [id, latest, type])
}
