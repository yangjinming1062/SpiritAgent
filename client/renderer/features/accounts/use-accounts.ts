import { useRef, useState } from 'react'

import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { useAsyncLoader } from '@/shared/hooks/use-async-loader'
import { captureAuthScope } from '@/shared/lib/authed-api'
import { shellApi } from '@/shared/platform/desktop'
import { notifyError } from '@/shared/store/notifications'
import { useStrings } from '@/shared/strings'
import { isAccountId, labelAccounts } from '@client-shared/accounts'

export function useAccounts() {
  const { data, error, reload } = useAsyncLoader(async () => {
    const accounts = await shellApi().desktop.accounts()
    const ids = new Set<string>()
    let active = false

    if (!Array.isArray(accounts)) {
      throw new Error('Missing account list')
    }

    for (const row of accounts) {
      if (
        !isAccountId(row?.id) ||
        ids.has(row.id) ||
        typeof row.active !== 'boolean' ||
        (active && row.active) ||
        typeof row.username !== 'string' ||
        !row.username.trim() ||
        typeof row.baseUrl !== 'string' ||
        !row.baseUrl.trim()
      ) {
        throw new Error('Invalid account list')
      }

      active ||= row.active
      ids.add(row.id)
    }

    return labelAccounts(accounts)
  })

  return { accounts: data, failed: error !== null, reload }
}

export function useAccountAction() {
  const t = useStrings()
  const [busy, setBusy] = useState(false)
  const begin = useAsyncGuard()
  const pending = useRef(false)

  async function run(action: () => Promise<unknown>, close: () => void) {
    const scope = captureAuthScope()

    if (!scope || pending.current) {
      return
    }

    const live = begin()
    pending.current = true
    setBusy(true)

    try {
      close()
      await action()
    } catch (error) {
      if (scope()) {
        notifyError(error, t.common.operationFailed)
      }
    } finally {
      pending.current = false

      if (live()) {
        setBusy(false)
      }
    }
  }

  return { busy, run }
}
