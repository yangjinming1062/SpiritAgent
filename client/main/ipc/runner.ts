import type { BrowserWindow } from 'electron'

import {
  type DesktopActivity,
  type DesktopRunnerState,
  type RunnerCallOutcome,
  type RunnerCallRequest
} from '@ipc/contracts'
import { errorMessage } from '@runtime'

import { isJsonValue } from '../../../shared/errors'
import { isRecord } from '../../../shared/is-record'
import type { RunnerResponse, RunnerTools } from '../../../shared/runner'
import { CLIENT_LIMITS } from '../../shared/constants'
import { readActivity } from '../runner/activity'
import type { RunnerBridge, RunnerBridgeEvent, RunnerBridgeOptions } from '../runner/bridge'
import type { CreateRunnerProcessOptions, RunnerProcess } from '../runner/process'
import type { CreateRunnerWsServerOptions, RunnerWsServer } from '../runner/rpc-ws'
import { isSenderWindow } from '../security/ipc-trust'
import type { BackendSessionPort } from '../shared/backend-port'
import type { MainIpc } from '../shared/ipc'
import * as store from '../shared/lib/runner-config-store'
import { RunnerNotConnectedError, RunnerRpcError, sendToWindow } from '../shared/utils'

export interface RunnerHostOptions {
  beginLockProbe: () => (locked: boolean | null) => boolean
  createRunnerBridge: (options: RunnerBridgeOptions) => RunnerBridge
  createRunnerProcess: (options: CreateRunnerProcessOptions) => RunnerProcess
  createRunnerWsServer: (options: CreateRunnerWsServerOptions) => RunnerWsServer
  ensureBackendSession: () => BackendSessionPort
  fileExists?: (p: string) => boolean
  getMainWindow: () => BrowserWindow | null | undefined
  rememberLog: (chunk: string) => void
  installedPython?: null | string
  spiritagentHome?: null | string
}

export interface RunnerHost {
  syncSession: () => Promise<void>
  shutdown: () => Promise<void>
  getTools: () => RunnerTools
  queryCall: (callId: string) => Promise<RunnerResponse<'calls.get'>>
  registerIpc: (ipcMain: MainIpc) => void
  dispatchCall: (request: RunnerCallRequest) => Promise<RunnerCallOutcome>
  cancelCall: (callId: string, sessionId: string) => Promise<boolean>
  onStatus: (handler: (event: RunnerBridgeEvent) => void) => () => void
}

// Runner 已给出确定结局的拒绝：工具报错或执行前被拒（failed）、同一 call_id 的参数冲突、非法标识；其余错误（取消、超时、断连、他处持有、日志判定未知）都不能证明工具没有产生副作用。
const DEFINITE_FAILURE_DISPOSITIONS = new Set(['conflict', 'failed', 'invalid_call_id'])

// 这些节只由桌面消费；未知配置仍参与比较，新增工具配置不会被遗漏。
const DESKTOP_CONFIG_SECTIONS = new Set(['companion', 'language', 'shortcuts', 'sync', 'ui'])

function runnerCallOutcomeFromError(error: unknown): RunnerCallOutcome {
  if (error instanceof RunnerNotConnectedError) {
    return { status: 'not_executed' }
  }

  if (error instanceof RunnerRpcError && error.disposition && DEFINITE_FAILURE_DISPOSITIONS.has(error.disposition)) {
    return { error: error.message, status: 'failed' }
  }

  return { status: 'unknown' }
}

/** Runner 桥的唯一持有者：懒创建、登录自动启停，并向 IPC 与外部读者暴露窄接口。 */
export function createRunnerHost(options: RunnerHostOptions): RunnerHost {
  let runnerBridge: null | RunnerBridge = null
  let owner: string | undefined
  let closed = false
  let appliedConfig: null | string = null
  let configGeneration = 0
  const statusHandlers = new Set<(event: RunnerBridgeEvent) => void>()

  const sessionId = () => options.ensureBackendSession().getSession()?.sessionId

  // 登录先于旧进程退出。只有原会话的取消可以继续送到已退役的桥。
  function currentBridge() {
    return !closed && owner && owner === sessionId() ? runnerBridge : null
  }

  function requireBridge() {
    const bridge = currentBridge()

    if (!bridge) {
      throw new RunnerNotConnectedError('Runner is unavailable for this session.')
    }

    return bridge
  }

  function ensureRunnerBridge(): RunnerBridge {
    if (runnerBridge) {
      return runnerBridge
    }

    const pushConfig = async (server: RunnerWsServer, force = false): Promise<boolean> => {
      requireBridge()

      if (force) {
        configGeneration++
        appliedConfig = null
      }

      const config = Object.fromEntries(
        Object.entries(store.read()).filter(([key]) => !DESKTOP_CONFIG_SECTIONS.has(key))
      )

      if (!isJsonValue(config)) {
        throw new Error('Runner config must contain JSON values')
      }

      const nextConfig = JSON.stringify(config)

      if (nextConfig === appliedConfig) {
        return false
      }

      const generation = configGeneration
      const result = await server.call('config.replace', { config }, { timeoutMs: CLIENT_LIMITS.runnerConfigTimeoutMs })

      if (result?.ok !== true) {
        throw new Error('Runner did not confirm its configuration')
      }

      if (generation === configGeneration) {
        appliedConfig = nextConfig
      }

      return true
    }

    runnerBridge = options.createRunnerBridge({
      spiritagentHome: options.spiritagentHome,
      // 桥与子进程日志自带 [runner-bridge]/[runner]/[runner-ws] 前缀。
      log: options.rememberLog,
      processFactory: () =>
        options.createRunnerProcess({
          spiritagentHome: options.spiritagentHome,
          installedPython: options.installedPython,
          devPython: process.env.SPIRITAGENT_DESKTOP_PYTHON || null,
          executable: process.env.SPIRITAGENT_DESKTOP_RUNNER_EXECUTABLE || null,
          fileExists: options.fileExists,
          log: options.rememberLog,
          repoRoot: process.env.SPIRITAGENT_DESKTOP_RUNNER_REPO_ROOT || null
        }),
      pushConfig,
      wsServerFactory: options.createRunnerWsServer
    })

    // 运行中保存配置后重新读取工具清单；握手时的推送由桥在读取清单前完成。
    store.setPushTarget(() => currentBridge()?.syncConfig())

    runnerBridge.onEvent(ev => {
      if ((ev.type === 'running' || ev.type === 'runner_ready') && !currentBridge()) {
        return
      }

      statusHandlers.forEach(handler => handler(ev))

      if (ev.type === 'running' || ev.type === 'runner_ready') {
        sendToWindow(options.getMainWindow(), 'spiritagent:runner:status', { tools: ev.tools ?? [], type: ev.type })
      } else {
        configGeneration++
        appliedConfig = null
        sendToWindow(options.getMainWindow(), 'spiritagent:runner:status', { type: ev.type })
      }
    })

    return runnerBridge
  }

  async function stop(reason: string) {
    const previous = owner
    const result = await runnerBridge?.stop({ reason })

    if (result && !result.ok) {
      throw new Error(result.errors?.join(', ') || 'Runner did not stop')
    }

    if (owner === previous) {
      owner = undefined
    }
  }

  async function syncSession(): Promise<void> {
    if (closed) {
      return
    }

    const target = sessionId()

    try {
      if (owner && owner !== target) {
        await stop(target ? 'account-switch' : 'session-cleared')
      }

      if (closed || !target || sessionId() !== target) {
        return
      }

      const bridge = ensureRunnerBridge()
      const { phase } = bridge.getStatus()

      if (phase === 'running' || phase === 'starting') {
        return
      }

      owner = target
      void bridge.start().catch(error => options.rememberLog(`[runner-bridge] start failed: ${errorMessage(error)}`))
    } catch (error) {
      options.rememberLog(`[runner-bridge] session change failed: ${errorMessage(error)}`)
    }
  }

  function shutdown() {
    closed = true

    return stop('app-quit')
  }

  async function queryCall(callId: string) {
    return requireBridge().dispatch(
      'calls.get',
      { call_id: callId },
      { timeoutMs: CLIENT_LIMITS.backendRequestTimeoutMs }
    )
  }

  async function dispatchCall(request: RunnerCallRequest): Promise<RunnerCallOutcome> {
    const name = request?.name
    const callId = request?.callId

    if (typeof name !== 'string' || !name || typeof callId !== 'string' || !callId) {
      throw new Error('runner:dispatch-call requires a tool name and call_id')
    }

    const args = request.args ?? {}

    if (!isRecord(args) || !isJsonValue(args)) {
      return { status: 'failed', error: 'Runner arguments must contain JSON values' }
    }

    try {
      const result = await requireBridge().dispatch(
        'tools.execute',
        {
          name,
          args,
          call_id: callId
        },
        { timeoutMs: CLIENT_LIMITS.runnerToolTimeoutMs }
      )

      return { result, status: 'completed' }
    } catch (error: unknown) {
      return runnerCallOutcomeFromError(error)
    }
  }

  async function cancelCall(callId: string, sessionId: string): Promise<boolean> {
    const bridge = runnerBridge

    if (owner !== sessionId || !bridge?.getStatus().wsServer?.connected) {
      return false
    }

    const reply = await bridge.dispatch(
      'calls.cancel',
      { call_id: callId },
      { timeoutMs: CLIENT_LIMITS.backendRequestTimeoutMs }
    )

    return reply.ok === true
  }

  function registerIpc(ipcMain: MainIpc): void {
    let probe: { sessionId: string; senderId: number; read: Promise<DesktopActivity> } | undefined

    ipcMain.handle('spiritagent:runner:activity', (event, sessionId) => {
      const { sender } = event

      function assertCurrent() {
        const session = options.ensureBackendSession().getSession()

        if (!session || session.sessionId !== sessionId || !isSenderWindow(sender, options.getMainWindow())) {
          throw new Error('Activity probe requires the active sprite session')
        }
      }

      assertCurrent()

      if (probe?.sessionId === sessionId && probe.senderId === sender.id) {
        return probe.read
      }

      const applyLock = options.beginLockProbe()

      const read = requireBridge()
        .dispatch('tools.execute', { args: {}, name: 'system.snapshot' }, { timeoutMs: 5000 })
        .then(raw => {
          assertCurrent()

          return readActivity(raw, applyLock)
        })
        .finally(() => {
          if (probe?.read === read) {
            probe = undefined
          }
        })

      probe = { sessionId, senderId: sender.id, read }

      return read
    })

    ipcMain.handle(
      'spiritagent:runner:get-state',
      async (): Promise<DesktopRunnerState> => ({ phase: currentBridge()?.getStatus().phase ?? 'idle' })
    )
  }

  return {
    syncSession,
    shutdown,
    getTools: () => currentBridge()?.getTools() ?? [],
    queryCall,
    registerIpc,
    dispatchCall,
    cancelCall,
    onStatus: handler => {
      statusHandlers.add(handler)

      return () => statusHandlers.delete(handler)
    }
  }
}
