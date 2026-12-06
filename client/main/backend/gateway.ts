import { setTimeout as delay } from 'node:timers/promises'

import { net } from 'electron'

import type { DesktopGatewaySnapshot, DesktopGatewayState, RunnerCallOutcome, RunnerCallRequest } from '@ipc/contracts'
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
import type { RunnerResponse, RunnerTools } from '../../../shared/runner'
import { CLIENT_LIMITS } from '../../shared/constants'
import type { BackendConnection } from '../shared/backend-port'

const TOOL_SYNC_ATTEMPTS = 3

interface GatewayOptions {
  ensureBackend: () => Promise<BackendConnection>
  getCurrentAuth: () => null | { sessionId: string; token: string }
  getTools: () => RunnerTools
  dispatchCall: (request: RunnerCallRequest) => Promise<RunnerCallOutcome>
  queryCall: (callId: string) => Promise<RunnerResponse<'calls.get'>>
  cancelCall: (callId: string) => Promise<boolean>
  mintWsTicket: (baseUrl: string, token: string, streamId?: string) => Promise<string>
  syncTimezone: (baseUrl: string, token: string) => Promise<void>
  onEvent: (event: GatewayEvent, authSessionId: string) => void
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
  return { state: 'idle', error: null, hasConnected: false, activeToolCount: 0, recovery: null, streamId: null }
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
  let toolsSignature: string | null = null
  let toolsSync = new AbortController()
  let toolsTail = Promise.resolve()
  const active = new Map<string, { cancelled: boolean; headless: boolean }>()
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
      activeToolCount: [...active.values()].filter(call => !call.cancelled && !call.headless).length,
      recovery: connection?.client.lastRecovery?.recovery ?? null,
      streamId: connection?.client.streamId || null
    }

    if (JSON.stringify(next) !== JSON.stringify(snapshot)) {
      snapshot = next
      options.onState(snapshot, authSessionId)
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
        settled = await options.cancelCall(callId)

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
      active.delete(callId)
      receipts.set(callId, result === undefined ? callResult({ status: 'unknown' }) : result)
      publish(snapshot.state)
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

  function renewToolsSync(): AbortSignal {
    toolsSync.abort()
    toolsSync = new AbortController()

    return toolsSync.signal
  }

  async function syncTools(tools = options.getTools()): Promise<void> {
    const client = connection?.client
    const epoch = revision
    const signal = renewToolsSync()
    const signature = JSON.stringify(tools)

    const task = toolsTail.then(async () => {
      if (!client || signature === toolsSignature) {
        return
      }

      for (let attempt = 1; attempt <= TOOL_SYNC_ATTEMPTS; attempt++) {
        if (!isCurrent(epoch) || signal.aborted || client.connectionState !== 'open') {
          return
        }

        // 发送后若缺回执，云端可能已替换清单，下一次应用不能依赖旧签名。
        toolsSignature = null

        try {
          await client.request('tools.sync', { tools }, CLIENT_LIMITS.backendRequestTimeoutMs)

          if (isCurrent(epoch) && !signal.aborted) {
            toolsSignature = signature
          }

          return
        } catch (error) {
          if (!isCurrent(epoch) || signal.aborted || client.connectionState !== 'open') {
            return
          }

          options.log(`[gateway] tools.sync failed (${attempt}/${TOOL_SYNC_ATTEMPTS}): ${errorMessage(error)}`)

          if (error instanceof SpiritAgentRpcError) {
            return
          }

          if (attempt === TOOL_SYNC_ATTEMPTS) {
            client.resetTransport('tools_sync_timeout')

            return
          }

          try {
            await delay(CLIENT_LIMITS.gatewayRetryDelayMs, undefined, { signal })
          } catch (error) {
            if (!signal.aborted) {
              throw error
            }

            return
          }
        }
      }
    })

    toolsTail = task.catch(error => options.log('[gateway] tools.sync failed: ' + errorMessage(error)))
    await toolsTail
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
      const call = active.get(callId)

      if (call) {
        call.cancelled = true

        if (prior?.action === 'recover') {
          active.delete(callId)
        }

        publish(snapshot.state)
      }

      void pollCall(callId, epoch)

      return
    }

    if (event.type !== 'tool.call') {
      options.onEvent(event, authSessionId!)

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

    const call = { cancelled: false, headless: payload.headless }
    const startedAt = performance.now()
    active.set(callId, call)
    publish(snapshot.state)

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

      if (!isCurrent(epoch)) {
        return
      }

      if (!call.cancelled && outcome.status === 'unknown') {
        recoverCall(callId, epoch, startedAt)

        return
      }

      active.delete(callId)
      publish(snapshot.state)

      if (!call.cancelled) {
        receipts.set(callId, callResult(outcome))
        void deliver(callId, epoch)
      }
    })()
  }

  async function verifyLogin(epoch: number): Promise<void> {
    const current = options.getCurrentAuth()

    if (!current || !isCurrent(epoch)) {
      return
    }

    const token = current.token

    try {
      const backend = await options.ensureBackend()

      if (!isCurrent(epoch) || backend.token !== token || options.getCurrentAuth()?.token !== token) {
        return
      }

      await options.mintWsTicket(backend.baseUrl, token, connection?.client.streamId || undefined)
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

  function clearAllTimers(): void {
    for (const control of callControls.values()) {
      clearTimeout(control.timer)
    }

    for (const timer of receiptTimers.values()) {
      clearTimeout(timer)
    }

    callControls.clear()
    receiptTimers.clear()
  }

  function replaceAuth(): void {
    const next = options.getCurrentAuth()

    if (next?.sessionId === authSessionId) {
      return
    }

    revision++
    const prior = connection
    connection = null
    prior?.close()

    for (const callId of new Set([...active.keys(), ...callControls.keys()])) {
      void options.cancelCall(callId).catch(error => options.log(errorMessage(error)))
    }

    clearAllTimers()
    active.clear()
    receipts.clear()
    delivering.clear()
    completed.clear()
    cancelled.clear()
    authSessionId = next?.sessionId ?? null
    snapshot = emptySnapshot()
    toolsSignature = null
    renewToolsSync()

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
        const backend = await options.ensureBackend()
        const current = options.getCurrentAuth()

        if (!isCurrent(epoch) || !current || current.token !== backend.token) {
          throw new Error('Gateway authentication changed')
        }

        const token = current.token

        const ticket = await options.mintWsTicket(backend.baseUrl, token, streamId).catch(error => {
          if (!isCurrent(epoch) || options.getCurrentAuth()?.token !== token) {
            throw new Error('Gateway authentication changed', { cause: error })
          }

          throw error
        })

        if (!isCurrent(epoch) || options.getCurrentAuth()?.token !== token) {
          throw new Error('Gateway authentication changed')
        }

        void options.syncTimezone(backend.baseUrl, token).catch(error => options.log(errorMessage(error)))

        return backend.baseUrl.replace(/^http/, 'ws') + '/api/gateway/ws?ticket=' + encodeURIComponent(ticket)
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
        toolsSignature = null
        void syncTools()
        reconcile()
      } else if (state === 'closed' || state === 'error') {
        toolsSignature = null
        renewToolsSync()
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
      void syncTools()
    },
    runnerStatus: (tools: RunnerTools) => {
      void syncTools(tools)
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
      if (!/^[1-9]\d{0,18}$/.test(sessionId) || authSessionId !== options.getCurrentAuth()?.sessionId) {
        throw new Error('Gateway authentication changed')
      }

      const backend = await options.ensureBackend()
      const current = options.getCurrentAuth()

      if (!current || current.sessionId !== authSessionId || current.token !== backend.token) {
        throw new Error('Gateway authentication changed')
      }

      const ticket = await options.mintWsTicket(backend.baseUrl, current.token, `realtime:${sessionId}`)

      if (options.getCurrentAuth()?.sessionId !== authSessionId) {
        throw new Error('Gateway authentication changed')
      }

      return `${backend.baseUrl.replace(/^http/, 'ws')}/api/realtime_voice/${encodeURIComponent(sessionId)}?ticket=${encodeURIComponent(ticket)}`
    },
    synchronize: (sessionId: string, conversationId: string, load: SnapshotLoader) =>
      authorize(sessionId).client.synchronize(conversationId, load),
    close: (): void => {
      revision++
      authSessionId = null
      renewToolsSync()
      connection?.close()
      connection = null
      clearAllTimers()
    }
  }
}

export type DesktopGateway = ReturnType<typeof createDesktopGateway>
