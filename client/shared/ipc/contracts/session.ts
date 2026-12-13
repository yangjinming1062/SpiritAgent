import type { BusinessError } from '../../../../shared/errors'
import type { GatewayEvent, RpcRequest } from '../../../../shared/gateway'
import type { SessionMessage, SessionRuntimeInfo } from '../../../../shared/protocol'

/** 会话历史磁盘快照；实时交付位置由主进程网关持有。 */
export interface SessionHistorySnapshot {
  info?: SessionRuntimeInfo
  messages: SessionMessage[]
}

export type DesktopGatewayState = 'closed' | 'connecting' | 'error' | 'idle' | 'open'

export interface DesktopGatewaySnapshot {
  state: DesktopGatewayState
  error: string | null
  hasConnected: boolean
  hasActiveTools: boolean
  recovery: 'replayed' | 'snapshot_required' | null
  streamId: string | null
}

export function sameGatewaySnapshot(previous: DesktopGatewaySnapshot | undefined, next: DesktopGatewaySnapshot) {
  return (
    previous !== undefined &&
    next.state === previous.state &&
    next.error === previous.error &&
    next.hasConnected === previous.hasConnected &&
    next.hasActiveTools === previous.hasActiveTools &&
    next.recovery === previous.recovery &&
    next.streamId === previous.streamId
  )
}

export type DesktopGatewayEvent = GatewayEvent

export type DesktopApiResult<T = unknown> =
  | { ok: true; value: T }
  | {
      ok: false
      status: number | null
      retryAfterMs?: number
      error: BusinessError
    }

export interface DesktopPresenceRequest {
  authSessionId: string
  signal: RpcRequest<'companion.signal'>
}
