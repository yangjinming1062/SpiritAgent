import { $auth } from '@/shared/store/auth'

import { log } from './log'
import { currentClearEpoch } from './storage'

export type AuthedApiResult<T> =
  | { ok: true; value: T | null }
  | { ok: false; reason: 'unauth' }
  | { ok: false; reason: 'err'; error: unknown }

/** 捕获发起时的鉴权会话与清理代次；返回的判活函数在二者任一变化（登出、换号）后为 false。未鉴权返回 null。 */
export function captureAuthScope(): (() => boolean) | null {
  const auth = $auth.get()

  if (auth.kind !== 'authenticated') {
    return null
  }

  const epoch = currentClearEpoch()
  const sessionId = auth.snapshot.sessionId

  return () => {
    const current = $auth.get()

    return current.kind === 'authenticated' && current.snapshot.sessionId === sessionId && currentClearEpoch() === epoch
  }
}

/** 收窄到成功结果；真实请求错误记一条警告，登出（unauth）静默。 */
export function apiSucceeded<T>(
  result: AuthedApiResult<T>,
  scope: string,
  message: string
): result is Extract<AuthedApiResult<T>, { ok: true }> {
  if (!result.ok && result.reason === 'err') {
    log.warn(scope, message, result.error)
  }

  return result.ok
}

// 仅合并同一账户的在途读取。保存或推送后，旧结果不能覆盖新状态。
export function sharedAccountRead<T>(load: (current: () => boolean) => Promise<T>) {
  let generation = 0
  let pending: { current: () => boolean; promise: Promise<T> } | undefined

  function read() {
    if (pending?.current()) {
      return pending.promise
    }

    const scope = captureAuthScope()
    const version = ++generation
    const current = (): boolean => generation === version && !!scope?.()

    const promise = load(current).finally(() => {
      if (pending?.current === current) {
        generation++
        pending = undefined
      }
    })

    if (version === generation) {
      pending = { current, promise }
    }

    return promise
  }

  return {
    read,
    invalidate() {
      generation++
      pending = undefined
    }
  }
}

// 一轮通知共用一次读取。若请求发出后又收到变化，只发布补查的结果。
export function refreshOnSignal(update: (current: () => boolean) => Promise<boolean>) {
  let revision = 0

  const group = sharedAccountRead(async live => {
    await Promise.resolve()

    while (live()) {
      const start = revision
      const applied = await update(() => live() && revision === start)

      if (revision === start) {
        if (live()) {
          group.invalidate()
        }

        return applied
      }
    }

    return false
  })

  return () => {
    revision++

    return group.read()
  }
}
