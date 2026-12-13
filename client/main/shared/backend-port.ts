import type { DesktopAccount, DesktopAuthSnapshot } from '@ipc/contracts'

import type { ApiOperation } from '../../../shared/api'

export type BackendClientContext = ApiOperation<'user.activate'>['body']['client_context']

export interface BackendConnection {
  baseUrl: string
  token: null | string
}

// 登录地址与凭据在主进程一次读取，不向 IPC 的会话快照附带令牌。
export interface BackendAuth {
  accountId: string
  baseUrl: string
  sessionId: string
  token: string
}

export type GetCurrentAuth = () => BackendAuth | null

export interface BackendSessionPort {
  getSession: () => null | DesktopAuthSnapshot
  getCurrentAuth: GetCurrentAuth
  activate: (payload?: { clientContext?: BackendClientContext; code?: string }) => Promise<DesktopAuthSnapshot>
  /** Token 失效后仍返回本机选中的账户。 */
  getSelectedAccount: () => Pick<DesktopAccount, 'id' | 'baseUrl'> | null
  listAccounts: () => DesktopAccount[]
  logout: (
    sessionId: string
  ) => Promise<{ backendUnreachable?: boolean; error?: string; ignored?: boolean; ok: boolean }>
  refresh: (payload?: { clientContext?: BackendClientContext }) => Promise<DesktopAuthSnapshot>
  removeAccount: (accountId: string) => Promise<void>
  restoreSession: () => Promise<null | DesktopAuthSnapshot>
  switchAccount: (accountId: string, payload?: { clientContext?: BackendClientContext }) => Promise<DesktopAuthSnapshot>
}
