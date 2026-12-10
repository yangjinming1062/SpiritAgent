import { useStore } from '@nanostores/react'
import { useEffect, useRef } from 'react'

import { $auth } from '@/shared/store/auth'
import { $gatewayState } from '@/shared/store/gateway'

import { $lifeRevision, refreshLife } from '../store'

export function useLife(visible = true): void {
  const revision = useStore($lifeRevision)
  const auth = useStore($auth)
  const gateway = useStore($gatewayState)
  const previous = useRef(gateway)

  useEffect(() => {
    const reconnected = previous.current !== 'open' && gateway === 'open'
    previous.current = gateway

    if (visible && auth.kind === 'authenticated') {
      void refreshLife({ reconnected })
    }
  }, [visible, auth, gateway, revision])
}
