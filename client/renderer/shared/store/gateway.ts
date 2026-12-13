import { atom } from 'nanostores'

import type { ConnectionState, GatewayEvent } from '@/shared/lib/gateway-protocol'
import type { SessionSnapshot } from '@protocol'

export interface SpiritAgentGatewayLike {
  readonly isPresentationHost: boolean
  receiveSnapshot?: (snapshot: SessionSnapshot) => void
}

// 所有窗口通过主进程 IPC 访问同一账户连接。
export const $gateway = atom<SpiritAgentGatewayLike | null>(null)

export const $gatewayState = atom<ConnectionState>('idle')
export const $gatewayToolsActive = atom(false)
export type ResourceChange = Extract<GatewayEvent, { type: 'media.review.updated' | 'memory.changed' }>
export const $resourceChange = atom<ResourceChange | null>(null)

export function setPrimaryGateway(gateway: SpiritAgentGatewayLike | null): void {
  $gateway.set(gateway)
  $resourceChange.set(null)
  $gatewayState.set(gateway ? $gatewayState.get() : 'closed')
  $gatewayToolsActive.set(false)
}

export function reportPrimaryGatewayState(state: ConnectionState, hasActiveTools: boolean): void {
  $gatewayState.set(state)
  $gatewayToolsActive.set(hasActiveTools)
}
