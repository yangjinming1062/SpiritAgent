import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { errorMessage, sleep } from '@runtime'

import type {
  RunnerMethod,
  RunnerRequest,
  RunnerRequester,
  RunnerRequestOptions,
  RunnerResponse,
  RunnerTools
} from '../../../shared/runner'
import { atomicWriteFile, createSerialQueue, RunnerNotConnectedError } from '../shared/utils'

import type { RunnerProcess, RunnerProcessState } from './process'
import type { CreateRunnerWsServerOptions, RunnerWsEvent, RunnerWsServer, RunnerWsStatus } from './rpc-ws'

// macOS 的 sun_path 上限为 104 字节；留出余量以确保不超限。
const MAC_SOCK_PATH_BYTE_LIMIT = 100
// 三次完整握手最多 45 秒 RPC + 750 ms 退避；外层另留进程启动与调度余量。
const READY_TIMEOUT_MS = 60_000
const HANDSHAKE_ATTEMPTS = 3

function computeDesktopEndpoint(spiritagentHome?: null | string): { path: string; transport: string } {
  if (process.platform === 'win32') {
    return { path: `\\\\.\\pipe\\spiritagent-runner-${process.pid}`, transport: 'pipe' }
  }

  // 每次启动独占一个地址，不删除上次崩溃遗留或其他进程占用的路径。
  const name = `runner-${crypto.randomBytes(8).toString('hex')}.sock`

  for (const dir of [spiritagentHome, os.tmpdir(), '/tmp']) {
    if (dir) {
      const target = path.join(dir, name)

      if (Buffer.byteLength(target) <= MAC_SOCK_PATH_BYTE_LIMIT) {
        return { path: target, transport: 'unix' }
      }
    }
  }

  throw new Error('No suitable Runner socket directory')
}

export interface RunnerBridgeStartOptions {
  readyTimeoutMs?: number
}

export interface RunnerBridgeOptions {
  spiritagentHome?: null | string
  log?: (chunk: string) => void
  processFactory: () => RunnerProcess
  pushConfig: (server: RunnerWsServer, force?: boolean) => Promise<boolean>
  wsServerFactory: (options: CreateRunnerWsServerOptions) => RunnerWsServer
}

interface RunnerBridgeState {
  lastError: null | string
  phase: 'error' | 'idle' | 'running' | 'starting' | 'stopped' | 'stopping'
  startedAt: null | number
  stoppedAt: null | number
}

export interface RunnerBridgeStatus extends RunnerBridgeState {
  runner: null | RunnerProcessState
  wsServer: null | RunnerWsStatus
}

export type RunnerBridgeEvent =
  | { tools: RunnerTools | null; type: 'runner_ready' | 'running' }
  | { error: Error; phase: string; type: 'error' }
  | { errors?: string[]; reason?: string; type: 'stopped' | 'stopping' }

export interface RunnerBridge {
  dispatch: RunnerRequester
  getStatus: () => RunnerBridgeStatus
  getTools: () => RunnerTools
  onEvent: (callback: (event: RunnerBridgeEvent) => void) => () => void
  start: (args?: RunnerBridgeStartOptions) => Promise<RunnerBridgeStatus>
  stop: (options?: { reason?: string }) => Promise<{ errors?: string[]; noop?: boolean; ok: boolean }>
  syncConfig: () => Promise<void>
}

export function createRunnerBridge(options: RunnerBridgeOptions): RunnerBridge {
  const log = typeof options.log === 'function' ? options.log : () => {}
  const emitter = new EventEmitter()

  const publish = (event: RunnerBridgeEvent): void => {
    emitter.emit('event', event)
  }

  const onEvent = (callback: (event: RunnerBridgeEvent) => void) => {
    emitter.on('event', callback)

    return () => emitter.off('event', callback)
  }

  const { processFactory, pushConfig, wsServerFactory } = options

  let runnerProcess: null | RunnerProcess = null
  let wsServer: null | RunnerWsServer = null
  let cachedTools: RunnerTools | null = null
  let toolsGeneration = 0
  let handshakePending = false
  let hasBeenReady = false
  const enqueueConfig = createSerialQueue()
  let queuedConfig: { generation: number; task: Promise<void> } | undefined
  let subUnsubFns: Array<() => void> = []
  let endpointFilePath: null | string = null
  let starting: Promise<RunnerBridgeStatus> | null = null
  let stopping: ReturnType<RunnerBridge['stop']> | undefined

  let state: RunnerBridgeState = {
    lastError: null,
    phase: 'idle',
    startedAt: null,
    stoppedAt: null
  }

  // start/stop 操作代数：stop 递增后，被打断的 start 在 await 恢复时自废。
  let opGeneration = 0

  function setState(patch: Partial<RunnerBridgeState>): void {
    state = { ...state, ...patch }
  }

  function getStatus(): RunnerBridgeStatus {
    return {
      ...state,
      runner: runnerProcess?.getStatus() ?? null,
      wsServer: wsServer?.getStatus() ?? null
    }
  }

  function fail(phase: 'error' | 'stopped', error: unknown): Error {
    const err = error instanceof Error ? error : new Error(String(error))
    toolsGeneration++
    cachedTools = null
    setState({ lastError: err.message, phase })
    publish({ error: err, phase, type: 'error' })

    if (phase === 'error') {
      publish({ errors: [err.message], reason: err.message, type: 'stopped' })
    }

    return err
  }

  // 就绪事件：握手完成与运行中清单变化共用，宿主据此重新同步工具。
  function publishReady(type: 'running' | 'runner_ready'): void {
    publish({ tools: cachedTools, type })
  }

  // 断连、停止或下一次握手使旧查询失效，旧连接不能重新发布执行资格。
  function isStale(server: RunnerWsServer, generation: number): boolean {
    return generation !== toolsGeneration || server !== wsServer || !server.getStatus().connected
  }

  function detachSubs(): void {
    for (const off of subUnsubFns) {
      try {
        off()
      } catch {
        /* 早已解绑 */
      }
    }

    subUnsubFns = []
  }

  async function writeEndpointFile(endpoint: { path: string; token: string; transport: string }): Promise<void> {
    const spiritagentHome = options.spiritagentHome

    if (!spiritagentHome) {
      return
    }

    endpointFilePath = path.join(spiritagentHome, 'desktop-endpoint.json')

    const payload = JSON.stringify({
      path: endpoint.path,
      pid: process.pid,
      timestamp: Date.now(),
      token: endpoint.token,
      transport: endpoint.transport
    })

    await atomicWriteFile(endpointFilePath, payload)
    log(`[runner-bridge] wrote endpoint file: transport=${endpoint.transport} path=${endpoint.path} pid=${process.pid}`)
  }

  function cleanupEndpointFile(): void {
    if (!endpointFilePath) {
      return
    }

    try {
      fs.unlinkSync(endpointFilePath)
      log('[runner-bridge] cleaned up endpoint file')
    } catch (error: unknown) {
      const err = error as { code?: string; message?: string }

      if (err?.code !== 'ENOENT') {
        log(`[runner-bridge] failed to cleanup endpoint file: ${errorMessage(error)}`)
      }
    }

    endpointFilePath = null
  }

  async function stopResources(reason: string): Promise<string[]> {
    const server = wsServer
    const runner = runnerProcess
    const pid = runner?.getStatus().pid

    const [socketResult, processResult] = await Promise.allSettled([
      Promise.resolve().then(() => server?.stop()),
      Promise.resolve().then(() => runner?.stop({ reason }))
    ])

    const errors: string[] = []

    if (socketResult.status === 'rejected') {
      errors.push(errorMessage(socketResult.reason))
    } else if (socketResult.value?.ok === false) {
      errors.push('Runner socket did not close.')
    } else if (wsServer === server) {
      wsServer = null
    }

    if (processResult.status === 'rejected') {
      errors.push(errorMessage(processResult.reason))
    } else if (processResult.value?.ok === false || runner?.getStatus().running) {
      errors.push(`Runner process pid=${pid} is still alive after stop.`)
    } else if (runnerProcess === runner) {
      runnerProcess = null
    }

    return errors
  }

  async function rollback(reason: string): Promise<string[]> {
    toolsGeneration++
    handshakePending = false
    cachedTools = null
    detachSubs()
    const errors = await stopResources(reason)
    cleanupEndpointFile()

    return errors
  }

  function start(args: RunnerBridgeStartOptions = {}): Promise<RunnerBridgeStatus> {
    if (starting || stopping || state.phase === 'starting' || state.phase === 'running') {
      return Promise.reject(new Error('Runner bridge is already running.'))
    }

    const generation = opGeneration

    const task =
      handshakePending && wsServer?.getStatus().connected
        ? syncConfig().then(() => {
            const status = getStatus()

            if (generation !== opGeneration) {
              throw new Error('Runner bridge recovery was superseded by stop or restart.')
            }

            if (status.phase !== 'running') {
              throw new Error(status.lastError || 'Runner bridge recovery was superseded.')
            }

            return status
          })
        : startRuntime(args)

    starting = task

    return task.finally(() => {
      if (starting === task) {
        starting = null
      }
    })
  }

  async function startRuntime(args: RunnerBridgeStartOptions): Promise<RunnerBridgeStatus> {
    const gen = ++opGeneration
    hasBeenReady = false

    setState({
      lastError: null,
      phase: 'starting',
      startedAt: Date.now(),
      stoppedAt: null
    })

    // stopped / error 终态可能仍持有上一轮的 WS 服务、子进程与端点文件（断连后 Runner 会重连）；重建前先收尾，避免新旧服务争用同一管道路径。
    const errors = await rollback('restart')

    if (gen !== opGeneration) {
      throw new Error('Runner bridge start was superseded by stop.')
    }

    if (errors.length) {
      throw fail('error', new Error(errors.join(', ')))
    }

    let rollbackReason = 'initialization'
    let cancelReadyWait: (() => void) | undefined

    try {
      const processInstance = processFactory()
      runnerProcess = processInstance

      const offProcess = processInstance.onEvent(ev => {
        if (ev.type === 'error' && state.phase !== 'stopping') {
          handshakePending = false
          fail('error', ev.error)
        } else if (ev.type === 'exit') {
          handshakePending = false

          if (state.phase === 'running' || state.phase === 'stopped') {
            fail('stopped', new Error(`Runner exited (code=${ev.code}, signal=${ev.signal})`))
          } else if (state.phase === 'starting') {
            // 主动 stop 走 stopping，不在此记 error；仅启动期异常退出算 error。
            fail('error', new Error(`Runner exited during ${state.phase} (code=${ev.code}, signal=${ev.signal})`))
          }
        }
      })

      subUnsubFns.push(offProcess)

      const authToken = crypto.randomBytes(32).toString('hex')
      const endpoint = computeDesktopEndpoint(options.spiritagentHome)

      const wsInstance = wsServerFactory({
        authToken,
        log: options.log
      })

      wsServer = wsInstance

      const offWs = wsInstance.onEvent((ev: RunnerWsEvent) => {
        if (ev.type === 'runner_ready') {
          void handleRunnerReady().catch(error => {
            log(`[runner-bridge] handshake failed: ${errorMessage(error)}`)
          })
        } else if (ev.type === 'connected') {
          if (state.phase === 'stopping') {
            return
          }

          toolsGeneration++
          cachedTools = null
          handshakePending = false

          const wasRunning = state.phase === 'running'
          // 初次启动有就绪等待；重连尚未报告 ready 时可由 会话同步重建。
          const awaitingStartup = starting !== null && state.phase === 'starting'
          setState({ phase: awaitingStartup ? 'starting' : 'stopped' })

          if (wasRunning) {
            publish({ reason: 'Runner connection awaits handshake.', type: 'stopped' })
          }
        } else if (ev.type === 'disconnected') {
          toolsGeneration++
          cachedTools = null
          handshakePending = false

          if (state.phase !== 'stopping' && state.phase !== 'error') {
            fail('stopped', new Error('Runner disconnected from WS server.'))
          }
        } else if (ev.type === 'error') {
          log(`[runner-bridge] ws server error: ${errorMessage(ev.error)}`)
        }
      })

      subUnsubFns.push(offWs)

      rollbackReason = 'ws-server-start'

      const assertCurrentStart = (): void => {
        if (gen !== opGeneration) {
          rollbackReason = 'start-superseded'
          throw new Error('Runner bridge start was superseded by stop.')
        }
      }

      await wsInstance.start({ path: endpoint.path })
      assertCurrentStart()
      log(`[runner-bridge] WS server listening on ${endpoint.transport} ${endpoint.path}`)
      rollbackReason = 'endpoint-publish'
      await writeEndpointFile({ ...endpoint, token: authToken })
      assertCurrentStart()

      rollbackReason = 'process-start'
      const readyWait = waitUntilReady(args.readyTimeoutMs ?? READY_TIMEOUT_MS)
      cancelReadyWait = readyWait.cancel
      // spawn 失败可能先于 await 就绪，仍须消费等待期间的失败。
      void readyWait.promise.catch(() => {})
      await processInstance.start({ authToken, endpointPath: endpoint.path })
      assertCurrentStart()

      rollbackReason = 'ready-timeout'
      await readyWait.promise
      assertCurrentStart()
    } catch (error) {
      if (gen !== opGeneration) {
        throw error
      }

      // 握手耗尽时保留连接，配置保存、再次 ready 或会话同步可原位重试。
      if (
        handshakePending &&
        wsServer?.getStatus().connected &&
        runnerProcess?.getStatus().running &&
        state.phase === 'stopped'
      ) {
        throw error
      }

      const cleanupErrors = await rollback(rollbackReason)

      if (gen === opGeneration) {
        if (cleanupErrors.length) {
          throw fail('error', new Error(`${errorMessage(error)}. ${cleanupErrors.join(', ')}`, { cause: error }))
        }

        if (state.phase === 'error' && state.lastError === errorMessage(error)) {
          throw error
        }

        throw fail('error', error)
      }

      throw error
    } finally {
      cancelReadyWait?.()
    }

    return getStatus()
  }

  function waitUntilReady(timeoutMs: number): { cancel: () => void; promise: Promise<void> } {
    let cancel = () => {}

    const promise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cancel()
        reject(new Error(`Runner failed to become ready within ${timeoutMs}ms`))
      }, timeoutMs)

      const off = onEvent(event => {
        if (event.type === 'running' || event.type === 'runner_ready') {
          cancel()
          resolve()
        } else if (event.type === 'error' || event.type === 'stopping' || event.type === 'stopped') {
          cancel()
          reject(event.type === 'error' ? event.error : new Error(event.reason || 'Runner stopped before ready.'))
        }
      })

      cancel = () => {
        clearTimeout(timer)
        off()
      }
    })

    return { cancel, promise }
  }

  async function handleRunnerReady(): Promise<void> {
    const server = wsServer

    if (!server || !server.getStatus().connected || state.phase === 'stopping') {
      return
    }

    const generation = ++toolsGeneration
    log('[runner-bridge] runner_ready received')
    const wasRunning = state.phase === 'running'
    cachedTools = null
    handshakePending = true

    setState({ phase: 'starting' })

    if (wasRunning) {
      publish({ reason: 'Runner renewed its handshake.', type: 'stopped' })
    }

    await enqueueConfig(() => completeHandshake(server, generation))
  }

  async function readReadyTools(
    server: RunnerWsServer,
    generation: number,
    applyConfig: boolean
  ): Promise<RunnerTools | null> {
    for (let attempt = 1; attempt <= HANDSHAKE_ATTEMPTS; attempt++) {
      if (isStale(server, generation)) {
        return null
      }

      try {
        if (applyConfig) {
          if (!(await pushConfig(server, true))) {
            throw new Error('Runner did not confirm its configuration')
          }

          if (isStale(server, generation)) {
            return null
          }
        }

        const { tools } = await server.call('tools.list', {}, { timeoutMs: 10_000 })

        return isStale(server, generation) ? null : tools
      } catch (error) {
        if (isStale(server, generation)) {
          return null
        }

        const stage = applyConfig ? 'handshake' : 'tools.list'
        log(`[runner-bridge] ${stage} attempt ${attempt} failed: ${errorMessage(error)}`)

        if (attempt === HANDSHAKE_ATTEMPTS) {
          throw error
        }

        await sleep(250 * attempt)
      }
    }

    return null
  }

  async function completeHandshake(server: RunnerWsServer, generation: number): Promise<void> {
    try {
      const tools = await readReadyTools(server, generation, true)

      if (tools === null || isStale(server, generation)) {
        return
      }

      cachedTools = tools
      handshakePending = false
      setState({ lastError: null, phase: 'running' })
      publishReady(hasBeenReady ? 'runner_ready' : 'running')
      hasBeenReady = true
    } catch (error) {
      if (!isStale(server, generation)) {
        throw fail('stopped', error)
      }
    }
  }

  function syncConfig(): Promise<void> {
    const server = wsServer
    const generation = toolsGeneration

    // 只合并尚未开始的同步。发送期间产生的编辑要等上一次回执后再读取。
    if (queuedConfig?.generation === generation) {
      return queuedConfig.task
    }

    const task = enqueueConfig(async () => {
      if (queuedConfig?.task === task) {
        queuedConfig = undefined
      }

      if (!server || isStale(server, generation)) {
        return
      }

      if (handshakePending) {
        await completeHandshake(server, generation)

        return
      }

      if (state.phase !== 'running') {
        return
      }

      try {
        const pushed = await pushConfig(server)

        if (!pushed || isStale(server, generation) || state.phase !== 'running') {
          return
        }

        // 新配置已生效，读取清单期间暂停新调用，旧调用仍可查询或取消。
        const hadTools = Boolean(cachedTools?.length)
        cachedTools = null

        if (hadTools) {
          publishReady('runner_ready')
        }

        const tools = await readReadyTools(server, generation, false)

        if (tools === null || isStale(server, generation)) {
          return
        }

        cachedTools = tools
        publishReady('runner_ready')
      } catch (error) {
        if (!isStale(server, generation)) {
          handshakePending = true
          throw fail('stopped', error)
        }
      }
    })

    queuedConfig = { generation, task }

    return task
  }

  function stop({ reason }: { reason?: string } = {}): ReturnType<RunnerBridge['stop']> {
    if (stopping) {
      return stopping
    }

    if (state.phase === 'idle' || (state.phase === 'stopped' && !wsServer && !runnerProcess)) {
      return Promise.resolve({ noop: true, ok: true })
    }

    stopping = Promise.resolve()
      .then(() => finishStop(reason))
      .finally(() => {
        stopping = undefined
      })

    return stopping
  }

  async function finishStop(reason?: string): ReturnType<RunnerBridge['stop']> {
    opGeneration++
    toolsGeneration++
    handshakePending = false
    cachedTools = null
    setState({ phase: 'stopping' })
    publish({ reason, type: 'stopping' })
    log(`[runner-bridge] stop reason=${reason || 'unspecified'}`)

    // 旧启动可能仍在等待就绪或回滚；收尾前不得让新实例复用这些资源。
    const [errors] = await Promise.all([stopResources(reason || 'desktop-stop'), starting?.catch(() => {})])

    cleanupEndpointFile()
    detachSubs()
    const ok = errors.length === 0
    setState({ phase: ok ? 'stopped' : 'error', lastError: ok ? null : errors.join(', '), stoppedAt: Date.now() })
    publish({ errors, reason, type: 'stopped' })

    return { errors, ok }
  }

  async function dispatch<K extends RunnerMethod>(
    method: K,
    params: RunnerRequest<K>,
    opts: RunnerRequestOptions = {}
  ): Promise<RunnerResponse<K>> {
    if (!wsServer || !wsServer.getStatus()?.connected) {
      throw new RunnerNotConnectedError('Runner is not connected.')
    }

    if (
      method !== 'calls.cancel' &&
      method !== 'calls.get' &&
      (state.phase !== 'running' || handshakePending || cachedTools === null)
    ) {
      throw new RunnerNotConnectedError(`Runner is not ready: ${state.lastError || state.phase}.`)
    }

    return wsServer.call(method, params, opts)
  }

  function getTools(): RunnerTools {
    return state.phase === 'running' && wsServer?.getStatus().connected ? (cachedTools ?? []) : []
  }

  return {
    dispatch,
    getStatus,
    getTools,
    onEvent,
    start,
    stop,
    syncConfig
  }
}
