import { setTimeout as delay } from 'node:timers/promises'

import { net } from 'electron'

import {
  type DesktopGatewaySnapshot,
  type DesktopGatewayState,
  type RunnerCallOutcome,
  type RunnerCallRequest,
  sameGatewaySnapshot
} from '@ipc/contracts'
import { errorMessage } from '@runtime'

import { ApiError } from '../../../shared/errors'
import {
  GatewayConnection,
  type GatewayEvent,
  isJsonValue,
  type JsonValue,
  type RpcRequest,
  type SnapshotLoader,
  SpiritAgentRpcError
} from '../../../shared/gateway'
import { isResourceId } from '../../../shared/resource-id'
import type { RunnerResponse, RunnerTools } from '../../../shared/runner'
import { CLIENT_LIMITS } from '../../shared/constants'
import type { GetCurrentAuth } from '../shared/backend-port'

const TOOL_SYNC_ATTEMPTS = 3

interface GatewayOptions {
  getCurrentAuth: GetCurrentAuth
  getTools: () => RunnerTools
  dispatchCall: (request: RunnerCallRequest) => Promise<RunnerCallOutcome>
  queryCall: (callId: string) => Promise<RunnerResponse<'calls.get'>>
  cancelCall: (callId: string, sessionId: string) => Promise<boolean>
  mintWsTicket: (baseUrl: string, token: string, streamId?: string) => Promise<string>
  syncTimezone: (baseUrl: string, token: string) => Promise<void>
  onEvent: (event: GatewayEvent, authSessionId: string, readers?: ReadonlySet<number>) => void
  onState: (snapshot: DesktopGatewaySnapshot, authSessionId: string) => void
  onExpired: (authSessionId: string) => void
  log: (message: string) => void
}

function callResult(outcome: RunnerCallOutcome): JsonValue {
  switch (outcome.status) {
    case 'completed':
      return isJsonValue(outcome.result)
        ? outcome.result
        : { ok: false, error: 'Runner returned an invalid JSON result; the outcome is unknown.' }

    case 'failed':
      return { ok: false, error: outcome.error }

    case 'not_executed':
      return { ok: false, error: 'Not executed: the call did not reach the local runner.' }

    case 'unknown':
      return {
        ok: false,
        error: 'The tool outcome is unknown. It may have run; check its effects before considering another execution.'
      }
  }
}

function emptySnapshot(): DesktopGatewaySnapshot {
  return { state: 'idle', error: null, hasConnected: false, hasActiveTools: false, recovery: null, streamId: null }
}

type CallControl = {
  deadline: number
  running: boolean
  timer?: ReturnType<typeof setTimeout>
} & ({ action: 'cancel' } | { action: 'recover'; missingUntil: number })

export function createDesktopGateway(options: GatewayOptions) {
  let authSessionId: string | null = null
  let revision = 0
  let connection: GatewayConnection | null = null
  let snapshot = emptySnapshot()
  let catalog: { tools: RunnerTools; signature: string; controller: AbortController } | undefined
  let toolsTail = Promise.resolve()
  // 发起窗口经 IPC 回执取得同一份快照，只有其他窗口需要广播。
  const readingWindows = new Map<string, Set<number>>()
  const active = new Map<string, boolean>()
  let activeToolCount = 0
  const receipts = new Map<string, JsonValue>()
  const delivering = new Set<string>()
  const completed = new Set<string>()
  const cancelled = new Set<string>()
  const callControls = new Map<string, CallControl>()
  const receiptTimers = new Map<string, ReturnType<typeof setTimeout>>()

  const isCurrent = (epoch: number): boolean =>
    epoch === revision && authSessionId === options.getCurrentAuth()?.sessionId

  function publish(state: DesktopGatewayState, error = snapshot.error): void {
    if (!authSessionId) {
      return
    }

    const next: DesktopGatewaySnapshot = {
      state,
      error: state === 'open' ? null : error,
      hasConnected: snapshot.hasConnected || state === 'open',
      hasActiveTools: activeToolCount > 0,
      recovery: connection?.client.lastRecovery?.recovery ?? null,
      streamId: connection?.client.streamId || null
    }

    if (!sameGatewaySnapshot(snapshot, next)) {
      snapshot = next
      options.onState(snapshot, authSessionId)
    }
  }

  function endCall(callId: string) {
    const visible = active.get(callId)
    active.delete(callId)

    if (visible) {
      activeToolCount--

      if (activeToolCount === 0) {
        publish(snapshot.state)
      }
    }
  }

  async function deliver(callId: string, epoch: number): Promise<void> {
    const client = connection?.client

    if (!isCurrent(epoch) || !receipts.has(callId) || delivering.has(callId) || client?.connectionState !== 'open') {
      return
    }

    delivering.add(callId)

    try {
      await client.request('tool.result', { call_id: callId, result: receipts.get(callId)! })

      if (isCurrent(epoch)) {
        clearTimeout(receiptTimers.get(callId))
        receiptTimers.delete(callId)
        receipts.delete(callId)
        completed.add(callId)

        if (completed.size > CLIENT_LIMITS.maxCompletedGatewayCalls) {
          completed.delete(completed.values().next().value!)
        }
      }
    } catch (error) {
      if (isCurrent(epoch)) {
        options.log('[gateway] tool receipt retained: ' + errorMessage(error))

        if (!receiptTimers.has(callId)) {
          receiptTimers.set(
            callId,
            setTimeout(() => {
              receiptTimers.delete(callId)
              void deliver(callId, epoch)
            }, CLIENT_LIMITS.gatewayRetryDelayMs)
          )
        }
      }
    } finally {
      if (isCurrent(epoch)) {
        delivering.delete(callId)
      }
    }
  }

  async function pollCall(callId: string, epoch: number): Promise<void> {
    const control = callControls.get(callId)

    if (!isCurrent(epoch) || !control || control.running) {
      return
    }

    clearTimeout(control.timer)
    control.running = true
    const ownsControl = () => isCurrent(epoch) && callControls.get(callId) === control
    let result: JsonValue | undefined
    let settled = false

    try {
      if (control.action === 'cancel') {
        settled = await options.cancelCall(callId, authSessionId!)

        if (!ownsControl()) {
          return
        }
      }

      if (!settled) {
        const recorded = await options.queryCall(callId)

        if (!ownsControl()) {
          return
        }

        if (recorded.status === 'completed') {
          settled = true
          result = callResult({ status: 'completed', result: recorded.result })
        } else if (recorded.status === 'failed') {
          settled = true
          result = callResult({
            status: 'failed',
            error: recorded.error ?? 'Runner reported that the tool call failed.'
          })
        } else if (recorded.status === 'unknown') {
          settled = true
          result = recorded.error ? { ok: false, error: recorded.error } : callResult({ status: 'unknown' })
        } else if (
          control.action === 'recover' &&
          recorded.status === 'not_found' &&
          performance.now() >= control.missingUntil
        ) {
          settled = true
        }
      }
    } catch (error) {
      if (ownsControl()) {
        options.log(`[gateway] tool ${control.action} pending for ${callId}: ${errorMessage(error)}`)
      }
    }

    if (!ownsControl()) {
      return
    }

    const remaining = control.deadline - performance.now()

    if (!settled && remaining > 0) {
      control.running = false
      control.timer = setTimeout(
        () => void pollCall(callId, epoch),
        Math.min(remaining, CLIENT_LIMITS.gatewayRetryDelayMs)
      )

      return
    }

    callControls.delete(callId)

    if (control.action === 'recover') {
      endCall(callId)
      receipts.set(callId, result === undefined ? callResult({ status: 'unknown' }) : result)
      void deliver(callId, epoch)
    } else if (!settled) {
      options.log(`[gateway] Runner did not confirm cancellation for ${callId}`)
    }
  }

  function recoverCall(callId: string, epoch: number, startedAt = performance.now()): void {
    if (callControls.has(callId) || cancelled.has(callId) || receipts.has(callId) || completed.has(callId)) {
      return
    }

    const deadline = startedAt + CLIENT_LIMITS.runnerToolTimeoutMs + CLIENT_LIMITS.runnerRecoveryGraceMs
    callControls.set(callId, {
      action: 'recover',
      deadline,
      missingUntil: Math.min(deadline, performance.now() + CLIENT_LIMITS.runnerRecoveryGraceMs),
      running: false
    })
    void pollCall(callId, epoch)
  }

  function reconcile(): void {
    const epoch = revision

    for (const callId of receipts.keys()) {
      void deliver(callId, epoch)
    }

    for (const callId of callControls.keys()) {
      void pollCall(callId, epoch)
    }

    for (const callId of connection?.client.lastRecovery?.pending_calls ?? []) {
      if (!active.has(callId)) {
        recoverCall(callId, epoch)
      }
    }
  }

  function clearCatalog() {
    catalog?.controller.abort()
    catalog = undefined
  }

  function syncTools(tools = options.getTools()): void {
    const client = connection?.client

    if (client?.connectionState !== 'open' || catalog?.tools === tools) {
      return
    }

    const signature = JSON.stringify(tools)

    if (catalog?.signature === signature) {
      return
    }

    // Runner 每次刷新提供新清单。在途替换须按发送顺序完成，只重试最新一份。
    clearCatalog()
    const controller = new AbortController()
    catalog = { controller, tools, signature }
    const { signal } = controller
    const epoch = revision
    const current = () => !signal.aborted && isCurrent(epoch) && client.connectionState === 'open'

    const send = async () => {
      for (let attempt = 1; attempt <= TOOL_SYNC_ATTEMPTS && current(); attempt++) {
        try {
          const { count } = await client.request('tools.sync', { tools }, CLIENT_LIMITS.backendRequestTimeoutMs)

          if (count > tools.length) {
            throw new Error('Invalid tool count')
          }

          // 服务端会剔除与内置工具同名的条目。
          if (count < tools.length && current()) {
            options.log(`[gateway] accepted ${count}/${tools.length} local tools`)
          }

          return
        } catch (error) {
          if (!current()) {
            return
          }

          options.log(`[gateway] tools.sync failed (${attempt}/${TOOL_SYNC_ATTEMPTS}): ${errorMessage(error)}`)

          if (error instanceof SpiritAgentRpcError) {
            clearCatalog()

            return
          }

          if (attempt === TOOL_SYNC_ATTEMPTS) {
            client.resetTransport('tools_sync_timeout')

            return
          }

          await delay(CLIENT_LIMITS.gatewayRetryDelayMs, undefined, { signal })
        }
      }
    }

    toolsTail = toolsTail.then(send).catch(error => {
      if (!signal.aborted) {
        clearCatalog()
        options.log('[gateway] tools.sync failed: ' + errorMessage(error))
      }
    })
  }

  function receive(event: GatewayEvent, epoch: number): void {
    if (!isCurrent(epoch)) {
      return
    }

    if (event.type === 'tool.cancel') {
      const callId = event.payload.call_id

      if (cancelled.has(callId) || completed.has(callId)) {
        return
      }

      cancelled.add(callId)
      const prior = callControls.get(callId)
      clearTimeout(prior?.timer)
      callControls.set(callId, {
        action: 'cancel',
        deadline: performance.now() + CLIENT_LIMITS.runnerRecoveryGraceMs,
        running: false
      })
      endCall(callId)
      void pollCall(callId, epoch)

      return
    }

    if (event.type !== 'tool.call') {
      const readers = event.type === 'session.snapshot' ? readingWindows.get(event.session_id) : undefined
      options.onEvent(event, authSessionId!, readers)

      return
    }

    const payload = event.payload
    const callId = payload.call_id

    if (receipts.has(callId)) {
      void deliver(callId, epoch)

      return
    }

    if (active.has(callId) || completed.has(callId) || callControls.has(callId)) {
      return
    }

    if (cancelled.has(callId)) {
      receipts.set(callId, { ok: false, error: 'The call was cancelled. Check its effects before rerunning it.' })
      void deliver(callId, epoch)

      return
    }

    const startedAt = performance.now()
    active.set(callId, !payload.headless)

    if (!payload.headless) {
      activeToolCount++

      if (activeToolCount === 1) {
        publish(snapshot.state)
      }
    }
    void (async () => {
      let outcome: RunnerCallOutcome

      try {
        outcome = await options.dispatchCall({
          callId,
          name: payload.name,
          args: payload.args
        })
      } catch (error) {
        options.log('[gateway] tool dispatch interrupted: ' + errorMessage(error))
        outcome = { status: 'unknown' }
      }

      if (!isCurrent(epoch) || cancelled.has(callId)) {
        return
      }

      if (outcome.status === 'unknown') {
        recoverCall(callId, epoch, startedAt)

        return
      }

      endCall(callId)
      receipts.set(callId, callResult(outcome))
      void deliver(callId, epoch)
    })()
  }

  async function verifyLogin(epoch: number): Promise<void> {
    const current = options.getCurrentAuth()

    if (!current || !isCurrent(epoch)) {
      return
    }

    const token = current.token

    try {
      await options.mintWsTicket(current.baseUrl, token, connection?.client.streamId || undefined)
    } catch (error) {
      if (isCurrent(epoch) && options.getCurrentAuth()?.token === token) {
        if (error instanceof ApiError && error.isLoginExpired) {
          options.onExpired(current.sessionId)
        } else {
          options.log('[gateway] login verification failed: ' + errorMessage(error))
        }
      }
    }
  }

  function clearSession(): void {
    const previous = authSessionId
    revision++
    authSessionId = null
    clearCatalog()
    connection?.close()
    connection = null

    if (previous) {
      for (const callId of new Set([...active.keys(), ...callControls.keys()])) {
        void options.cancelCall(callId, previous).catch(error => options.log(errorMessage(error)))
      }
    }

    for (const control of callControls.values()) {
      clearTimeout(control.timer)
    }

    for (const timer of receiptTimers.values()) {
      clearTimeout(timer)
    }

    readingWindows.clear()
    callControls.clear()
    receiptTimers.clear()
    active.clear()
    activeToolCount = 0
    receipts.clear()
    delivering.clear()
    completed.clear()
    cancelled.clear()
    snapshot = emptySnapshot()
  }

  function replaceAuth(): void {
    const next = options.getCurrentAuth()

    if ((next?.sessionId ?? null) === authSessionId) {
      return
    }

    clearSession()
    authSessionId = next?.sessionId ?? null

    if (!next) {
      return
    }

    const epoch = revision

    const transport = new GatewayConnection({
      createSocket: url => new net.WebSocket(url),
      keepCoveredEvent: event =>
        event.type === 'message.bubble' && event.payload.bubble?.type === 'voice' && !!event.payload.bubble.audio,
      url: async streamId => {
        publish('connecting')
        const current = options.getCurrentAuth()

        if (!isCurrent(epoch) || !current || current.sessionId !== authSessionId) {
          throw new Error('Gateway authentication changed')
        }

        const token = current.token

        const ticket = await options.mintWsTicket(current.baseUrl, token, streamId).catch(error => {
          if (!isCurrent(epoch) || options.getCurrentAuth()?.token !== token) {
            throw new Error('Gateway authentication changed', { cause: error })
          }

          throw error
        })

        if (!isCurrent(epoch) || options.getCurrentAuth()?.token !== token) {
          throw new Error('Gateway authentication changed')
        }

        void options.syncTimezone(current.baseUrl, token).catch(error => options.log(errorMessage(error)))

        return current.baseUrl.replace(/^http/, 'ws') + '/api/gateway/ws?ticket=' + encodeURIComponent(ticket)
      },
      onExpired: () => {
        if (isCurrent(epoch)) {
          options.onExpired(next.sessionId)
        }
      },
      onError: error => {
        if (isCurrent(epoch)) {
          publish('error', errorMessage(error))
          options.log('[gateway] ' + errorMessage(error))

          if (error instanceof ApiError && error.code === 'gateway_policy_rejected') {
            void verifyLogin(epoch)
          }
        }
      }
    })

    connection = transport
    transport.client.onEvent(event => receive(event, epoch))
    transport.client.onState(state => {
      if (!isCurrent(epoch)) {
        return
      }

      publish(state)

      if (state === 'open') {
        clearCatalog()
        syncTools()
        reconcile()
      } else if (state === 'closed' || state === 'error') {
        clearCatalog()
      }
    })
  }

  function authorize(sessionId: string): GatewayConnection {
    replaceAuth()

    if (!connection || sessionId !== authSessionId) {
      throw new Error('Gateway authentication changed')
    }

    return connection
  }

  function restart(): void {
    replaceAuth()
    connection?.reconnect()
  }

  return {
    authChanged: restart,
    reconnect: () => {
      restart()
      syncTools()
    },
    runnerStatus: (tools: RunnerTools) => {
      syncTools(tools)
      reconcile()
    },
    getState: (sessionId: string): DesktopGatewaySnapshot => {
      const transport = authorize(sessionId)
      void transport.connect()

      return snapshot
    },
    presence: async (sessionId: string, signal: RpcRequest<'companion.signal'>): Promise<void> => {
      await authorize(sessionId).client.request('companion.signal', signal)
    },
    matchesAuth: (sessionId: string): boolean => sessionId === options.getCurrentAuth()?.sessionId,
    realtimeUrl: async (authSessionId: string, sessionId: string): Promise<string> => {
      const current = options.getCurrentAuth()

      if (!isResourceId(sessionId) || !current || current.sessionId !== authSessionId) {
        throw new Error('Gateway authentication changed')
      }

      const ticket = await options.mintWsTicket(current.baseUrl, current.token, `realtime:${sessionId}`)

      const latest = options.getCurrentAuth()

      if (latest?.sessionId !== authSessionId || latest.token !== current.token) {
        throw new Error('Gateway authentication changed')
      }

      return `${current.baseUrl.replace(/^http/, 'ws')}/api/realtime_voice/${encodeURIComponent(sessionId)}?ticket=${encodeURIComponent(ticket)}`
    },
    async synchronize(sessionId: string, conversationId: string, load: SnapshotLoader, senderId: number) {
      const transport = authorize(sessionId)
      const readers = readingWindows.get(conversationId) ?? new Set<number>()
      readers.add(senderId)
      readingWindows.set(conversationId, readers)

      try {
        return await transport.client.synchronize(conversationId, load)
      } finally {
        readers.delete(senderId)

        if (!readers.size && readingWindows.get(conversationId) === readers) {
          readingWindows.delete(conversationId)
        }
      }
    },
    close: clearSession
  }
}

export type DesktopGateway = ReturnType<typeof createDesktopGateway>
