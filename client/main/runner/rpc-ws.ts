import { EventEmitter } from 'node:events'
import http from 'node:http'

import type WebSocket from 'ws'
import { WebSocketServer } from 'ws'

import { isJsonValue } from '../../../shared/errors'
import { isRecord } from '../../../shared/is-record'
import type {
  RunnerMethod,
  RunnerRequest,
  RunnerRequester,
  RunnerRequestOptions,
  RunnerResponse
} from '../../../shared/runner'
import { isFiniteNumber, RunnerNotConnectedError, RunnerRpcError } from '../shared/utils'

// 匹配 Runner transport/desktop.py 的入站 WebSocket 帧上限。
const MAX_FRAME_BYTES = 16 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 120_000
const JSON_RPC_VERSION = '2.0'
const HEARTBEAT_INTERVAL_MS = 10_000
const HEARTBEAT_DEADLINE_MS = 120_000

export interface CreateRunnerWsServerOptions {
  authToken: string
  log?: (chunk: string) => void
}

export interface RunnerWsStatus {
  connected: boolean
  path: null | string
  pendingCalls: number
  transport: null | string
}

export type RunnerWsEvent =
  | { type: 'runner_ready' }
  | { code?: number; type: 'disconnected' }
  | { error: unknown; type: 'error' }
  | { type: 'connected' }

export interface RunnerWsServer {
  call: RunnerRequester
  getStatus: () => RunnerWsStatus
  onEvent: (callback: (event: RunnerWsEvent) => void) => () => void
  start: (options: { path: string }) => Promise<{ path: string; transport: string }>
  stop: () => Promise<{ ok: boolean }>
}

interface PendingCall {
  method: RunnerMethod
  callId?: string
  reject: (error: Error) => void
  resolve: (result: unknown) => void
  timer: NodeJS.Timeout
}

function validResult({ method, callId }: PendingCall, result: unknown): boolean {
  if (method === 'tools.execute') {
    return isJsonValue(result)
  }

  if (!isRecord(result)) {
    return false
  }

  switch (method) {
    case 'calls.cancel':
      return typeof result.ok === 'boolean'

    case 'config.replace':
      return result.ok === true

    case 'calls.get':
      return (
        result.call_id === callId &&
        typeof result.status === 'string' &&
        ['claimed', 'completed', 'failed', 'unknown', 'not_found'].includes(result.status) &&
        (result.error === null || typeof result.error === 'string') &&
        (result.claimed_at === null || isFiniteNumber(result.claimed_at)) &&
        (result.finished_at === null || isFiniteNumber(result.finished_at)) &&
        isJsonValue(result.result)
      )
    case 'tools.list': {
      if (!Array.isArray(result.tools)) {
        return false
      }

      const names = new Set<string>()

      for (const tool of result.tools) {
        if (
          !isRecord(tool) ||
          typeof tool.name !== 'string' ||
          !tool.name.trim() ||
          names.has(tool.name) ||
          typeof tool.description !== 'string' ||
          !isRecord(tool.parameters) ||
          !isJsonValue(tool.parameters)
        ) {
          return false
        }

        names.add(tool.name)
      }

      return true
    }
  }
}

export function createRunnerWsServer({ authToken, log = () => {} }: CreateRunnerWsServerOptions): RunnerWsServer {
  if (!authToken) {
    throw new Error('Missing Runner authentication token')
  }

  const emitter = new EventEmitter()
  const pending = new Map<string, PendingCall>()
  const httpServer = http.createServer((_request, response) => response.writeHead(426).end())
  const wss = new WebSocketServer({ noServer: true })
  const transport = process.platform === 'win32' ? 'pipe' : 'unix'
  let activeWs: WebSocket | null = null
  let nextId = 1
  let ipcPath: string | null = null
  let starting: ReturnType<RunnerWsServer['start']> | undefined
  let stopping: ReturnType<RunnerWsServer['stop']> | undefined

  function emit(event: RunnerWsEvent): void {
    emitter.emit('event', event)
  }

  function take(id: string) {
    const entry = pending.get(id)

    if (entry) {
      clearTimeout(entry.timer)
      pending.delete(id)
    }

    return entry
  }

  function rejectAllPending(error: Error): void {
    for (const id of pending.keys()) {
      take(id)?.reject(error)
    }
  }

  function handleRunnerMessage(ws: WebSocket, text: string) {
    let message: unknown

    try {
      message = JSON.parse(text)
    } catch {
      log('[runner-ws] malformed JSON')

      return
    }

    if (!isRecord(message)) {
      return
    }

    const { id, jsonrpc, method, params, error, result } = message

    if (!Object.hasOwn(message, 'method')) {
      // 本端生成、发送的 RPC id 均为字符串。迟到回包不能结算另一次调用。
      if (typeof id !== 'string') {
        return
      }

      const entry = take(id)

      if (!entry) {
        log('[runner-ws] late or unknown response')

        return
      }

      const invalid = () => new Error(`Invalid Runner RPC response for ${entry.method}.`)

      if (jsonrpc !== JSON_RPC_VERSION || Object.hasOwn(message, 'result') === Object.hasOwn(message, 'error')) {
        entry.reject(invalid())
      } else if (Object.hasOwn(message, 'error')) {
        if (
          !isRecord(error) ||
          !isFiniteNumber(error.code) ||
          !Number.isInteger(error.code) ||
          typeof error.message !== 'string'
        ) {
          entry.reject(invalid())

          return
        }

        const disposition = isRecord(error.data) ? error.data.disposition : null
        entry.reject(
          new RunnerRpcError(error.message, error.code, typeof disposition === 'string' ? disposition : null)
        )
      } else if (validResult(entry, result)) {
        entry.resolve(result)
      } else {
        entry.reject(invalid())
      }

      return
    }

    if (jsonrpc !== JSON_RPC_VERSION || typeof method !== 'string' || !method) {
      return
    }

    if (typeof id === 'string' || Number.isSafeInteger(id)) {
      ws.send(JSON.stringify({ jsonrpc, id, error: { code: -32601, message: 'Unknown method' } }))
    } else if (
      !Object.hasOwn(message, 'id') &&
      method === 'runner.ready' &&
      isRecord(params) &&
      !Object.keys(params).length
    ) {
      emit({ type: 'runner_ready' })
    } else {
      log('[runner-ws] rejected notification')
    }
  }

  function call<K extends RunnerMethod>(
    method: K,
    params: RunnerRequest<K>,
    { id: requestedId, timeoutMs }: RunnerRequestOptions = {}
  ): Promise<RunnerResponse<K>> {
    const ws = activeWs

    if (stopping || !ws || ws.readyState !== 1) {
      return Promise.reject(new RunnerNotConnectedError('Runner is not connected.'))
    }

    const id = requestedId === undefined ? `call_${nextId++}` : String(requestedId)

    if (pending.has(id)) {
      return Promise.reject(new Error('Runner request id is already in flight.'))
    }

    const timeout = isFiniteNumber(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 2147483647) : DEFAULT_TIMEOUT_MS

    return new Promise((resolve, reject) => {
      const frame = JSON.stringify({ id, jsonrpc: JSON_RPC_VERSION, method, params })

      if (Buffer.byteLength(frame) > MAX_FRAME_BYTES) {
        reject(new RunnerRpcError('Request exceeds the Runner frame size limit.', -32602, 'failed'))

        return
      }

      const timer = setTimeout(
        () => take(id)?.reject(new Error(`Runner call '${method}' timed out after ${timeout}ms.`)),
        timeout
      )

      const entry: PendingCall = {
        method,
        callId: 'call_id' in params && typeof params.call_id === 'string' ? params.call_id : undefined,
        timer,
        reject,
        resolve: value => resolve(value as RunnerResponse<K>)
      }

      pending.set(id, entry)

      try {
        ws.send(frame, error => {
          if (error && pending.get(id) === entry) {
            take(id)?.reject(error)
          }
        })
      } catch (error) {
        take(id)
        reject(error)
      }
    })
  }

  function onConnection(ws: WebSocket) {
    if (stopping) {
      ws.terminate()

      return
    }

    const old = activeWs
    activeWs = ws

    if (old) {
      rejectAllPending(new Error('Runner connection replaced.'))
      old.terminate()
    }

    let lastSeen = performance.now()

    const heartbeat = setInterval(() => {
      if (ws.readyState !== 1) {
        return
      }

      if (performance.now() - lastSeen > HEARTBEAT_DEADLINE_MS) {
        log('[runner-ws] heartbeat deadline exceeded')
        ws.terminate()

        return
      }

      ws.ping(undefined, false, error => {
        if (error) {
          ws.terminate()
        }
      })
    }, HEARTBEAT_INTERVAL_MS)

    ws.on('pong', () => {
      lastSeen = performance.now()
    })
    ws.on('message', data => {
      if (activeWs === ws) {
        lastSeen = performance.now()
        handleRunnerMessage(ws, data.toString())
      }
    })
    ws.on('close', code => {
      clearInterval(heartbeat)

      if (activeWs !== ws) {
        return
      }

      activeWs = null
      rejectAllPending(new Error('Runner disconnected.'))
      emit({ type: 'disconnected', code })
    })
    ws.on('error', error => {
      if (activeWs === ws) {
        emit({ type: 'error', error })
      }
    })
    emit({ type: 'connected' })
  }

  httpServer.on('upgrade', (request, socket, head) => {
    if (stopping || request.headers['x-spiritagent-auth'] !== authToken) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')

      return
    }

    wss.handleUpgrade(request, socket, head, onConnection)
  })
  wss.on('error', error => emit({ type: 'error', error }))

  function start({ path }: { path: string }): ReturnType<RunnerWsServer['start']> {
    if (stopping || !path) {
      return Promise.reject(new Error('Runner socket closed or missing path.'))
    }

    if (starting) {
      return starting
    }

    starting = new Promise<{ path: string; transport: string }>((resolve, reject) => {
      const mask = process.platform === 'win32' ? null : process.umask(0o077)
      httpServer.once('error', reject)

      try {
        httpServer.listen(path, () => {
          httpServer.removeListener('error', reject)
          ipcPath = path

          if (stopping) {
            reject(new Error('Runner socket startup interrupted.'))
          } else {
            resolve({ path, transport })
          }
        })
      } catch (error) {
        httpServer.removeListener('error', reject)
        reject(error)
      } finally {
        if (mask !== null) {
          process.umask(mask)
        }
      }
    }).catch(error => {
      starting = undefined
      throw error
    })

    return starting
  }

  async function closeServer() {
    // listen 结算前调用 close 会撤销启动回调。Unix 套接字路径由 Node 随监听器关闭移除。
    await Promise.allSettled([starting])

    for (const client of wss.clients) {
      client.terminate()
    }

    await Promise.all([
      new Promise<void>(resolve => wss.close(() => resolve())),
      new Promise<void>(resolve => {
        httpServer.close(() => resolve())
        httpServer.closeAllConnections()
      })
    ])
    ipcPath = null

    return { ok: true }
  }

  function stop(): ReturnType<RunnerWsServer['stop']> {
    activeWs = null
    rejectAllPending(new Error('Runner WS server stopped.'))
    stopping ??= closeServer()

    return stopping
  }

  return {
    call,
    start,
    stop,
    onEvent(callback) {
      emitter.on('event', callback)

      return () => emitter.off('event', callback)
    },
    getStatus: () => ({
      connected: activeWs?.readyState === 1,
      path: ipcPath,
      pendingCalls: pending.size,
      transport: ipcPath ? transport : null
    })
  }
}
