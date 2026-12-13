import { atom } from 'nanostores'

import { setStorageAccount } from '@/shared/lib/storage'
import { accountApi } from '@/shared/platform/desktop'
import { getStrings } from '@/shared/strings'
import { isAccountId } from '@client-shared/accounts'
import type { DesktopActivatePayload, DesktopAuthBroadcast, DesktopAuthSnapshot } from '@ipc/contracts'

import { setPrimaryGateway } from './gateway'

type AuthState =
  | { kind: 'pending' }
  | { kind: 'switching' }
  | { error?: string; kind: 'unauthenticated' }
  | { kind: 'authenticated'; snapshot: DesktopAuthSnapshot }

export const $auth = atom<AuthState>({ kind: 'pending' })
let broadcastQueue: Promise<void> = Promise.resolve()

export function currentAuthSessionId(): null | string {
  const auth = $auth.get()

  return auth.kind === 'authenticated' ? auth.snapshot.sessionId : null
}

function validSession(value: DesktopAuthSnapshot | null | undefined): value is DesktopAuthSnapshot {
  return (
    !!value &&
    isAccountId(value.accountId) &&
    typeof value.sessionId === 'string' &&
    !!value.sessionId.trim() &&
    typeof value.tokenExpiresAt === 'number' &&
    Number.isSafeInteger(value.tokenExpiresAt) &&
    value.tokenExpiresAt > Date.now()
  )
}

export async function hydrateAuth(): Promise<void> {
  let snapshot: DesktopAuthSnapshot | null

  try {
    snapshot = await accountApi().getSession()
  } catch {
    return updateAuth({ snapshot: null }, true, true)
  }

  return updateAuth({ snapshot }, true)
}

export function applyAuthBroadcast(payload: DesktopAuthBroadcast): Promise<void> {
  return updateAuth(payload, false)
}

// 首次读取与广播串行结算，排队期间到达的旧启动结果不能切走已登录账户。
function updateAuth(payload: DesktopAuthBroadcast, initial: boolean, failed = false): Promise<void> {
  const apply = async () => {
    const previous = $auth.get()

    if (initial && previous.kind !== 'pending') {
      return
    }

    const next = validSession(payload.snapshot) ? payload.snapshot : null

    if (previous.kind === 'authenticated' && previous.snapshot.sessionId !== next?.sessionId) {
      setPrimaryGateway(null)
    }

    if (previous.kind !== 'authenticated' || previous.snapshot.accountId !== next?.accountId) {
      $auth.set({ kind: 'switching' })
    }

    const removed = isAccountId(payload.removedAccountId) ? payload.removedAccountId : undefined
    await setStorageAccount(next?.accountId ?? null, removed)

    if (next) {
      $auth.set({ kind: 'authenticated', snapshot: next })
    } else {
      $auth.set({
        kind: 'unauthenticated',
        error: failed || payload.snapshot !== null ? getStrings().activation.restoreFailed : undefined
      })
    }
  }

  const result = broadcastQueue.then(apply, apply)
  broadcastQueue = result.catch(() => {})

  return result
}

export async function activate(payload: DesktopActivatePayload): Promise<void> {
  if (!validSession(await accountApi().activate(payload))) {
    throw new Error(getStrings().activation.failed)
  }
}

export async function expireSession(sessionId: string): Promise<void> {
  await accountApi().logout(sessionId)
}
