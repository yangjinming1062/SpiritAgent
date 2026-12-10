import type { BrowserWindow, IpcMain } from 'electron'

import { type DesktopRunnerState, IPC, type RunnerCallOutcome, type RunnerCallRequest } from '@ipc/contracts'
import { errorMessage } from '@runtime'

import { isJsonValue } from '../../../shared/gateway'
import { CLIENT_LIMITS } from '../../shared/constants'
import type { RunnerBridge, RunnerBridgeEvent, RunnerBridgeOptions, RunnerBridgeStatus } from '../runner/bridge'
import type { CreateRunnerProcessOptions, RunnerProcess } from '../runner/process'
import type { CreateRunnerWsServerOptions, RunnerWsServer } from '../runner/rpc-ws'
import { assertSpriteHost } from '../security/ipc-trust'
import type { BackendSessionPort } from '../shared/backend-port'
import * as store from '../shared/lib/runner-config-store'
import { RunnerNotConnectedError, RunnerRpcError, sendToWindow } from '../shared/utils'

export interface RunnerHostOptions {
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
  autoStart: () => void
  autoStop: () => Promise<void>
  getBridge: () => null | RunnerBridge
  registerIpc: (ipcMain: IpcMain) => void
  dispatchCall: (request: RunnerCallRequest) => Promise<RunnerCallOutcome>
  cancelCall: (callId: string) => Promise<boolean>
  onStatus: (handler: (event: RunnerBridgeEvent) => void) => () => void
  restartForCurrentSession: () => Promise<void>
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
  let appliedConfig: null | string = null
  let configGeneration = 0
  const statusHandlers = new Set<(event: RunnerBridgeEvent) => void>()

  function ensureRunnerBridge(): RunnerBridge {
    if (runnerBridge) {
      return runnerBridge
    }

    const pushConfig = async (server: RunnerWsServer, force = false): Promise<boolean> => {
      if (!runnerBridge) {
        return false
      }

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
    store.setPushTarget(() => runnerBridge?.syncConfig())

    runnerBridge.onEvent((ev: RunnerBridgeEvent) => {
      statusHandlers.forEach(handler => handler(ev))

      if (ev.type === 'running' || ev.type === 'runner_ready') {
        sendToWindow(options.getMainWindow(), IPC.event.runnerStatus, { tools: ev.tools ?? [], type: ev.type })
      } else {
        configGeneration++
        appliedConfig = null
        sendToWindow(options.getMainWindow(), IPC.event.runnerStatus, { type: ev.type })
      }
    })

    return runnerBridge
  }

  async function startForCurrentSession(): Promise<{
    error?: string
    noop?: boolean
    ok: boolean
    reason?: string
    status?: RunnerBridgeStatus
  }> {
    const session = options.ensureBackendSession().getSession()

    if (!session?.hasToken) {
      return { ok: false, reason: 'no-session' }
    }

    const bridge = ensureRunnerBridge()
    const status = bridge.getStatus()

    if (status.phase === 'running' || status.phase === 'starting') {
      return { noop: true, ok: true, status }
    }

    try {
      const next = await bridge.start()

      return { ok: true, status: next }
    } catch (error: unknown) {
      return { error: errorMessage(error), ok: false }
    }
  }

  async function stopCurrentSession({ reason }: { reason?: string } = {}): Promise<{
    errors?: string[]
    noop?: boolean
    ok: boolean
  }> {
    if (!runnerBridge) {
      return { noop: true, ok: true }
    }

    return runnerBridge.stop({ reason: reason || 'desktop-stop' })
  }

  function autoStart(): void {
    startForCurrentSession()
      .then(result => {
        if (!result?.ok && !result?.noop) {
          options.rememberLog(`[runner-bridge] auto-start failed: ${result.error || 'unknown'}`)
        }
      })
      .catch((error: unknown) => {
        options.rememberLog(`[runner-bridge] auto-start error: ${errorMessage(error)}`)
      })
  }

  async function autoStop(): Promise<void> {
    try {
      const result = await stopCurrentSession({ reason: 'session-cleared' })

      if (!result.ok) {
        options.rememberLog(`[runner-bridge] auto-stop failed: ${result.errors?.join(', ') || 'Runner did not stop'}`)
      }
    } catch (error) {
      options.rememberLog(`[runner-bridge] auto-stop failed: ${errorMessage(error)}`)
    }
  }

  async function restartForCurrentSession(): Promise<void> {
    try {
      const stopped = await stopCurrentSession({ reason: 'account-switch' })

      if (!stopped.ok) {
        options.rememberLog(
          `[runner-bridge] account switch stop failed: ${stopped.errors?.join(', ') || 'Runner did not stop'}`
        )

        return
      }

      const result = await startForCurrentSession()

      if (!result.ok && !result.noop) {
        options.rememberLog(
          `[runner-bridge] account switch start failed: ${result.error || result.reason || 'unknown'}`
        )
      }
    } catch (error) {
      options.rememberLog(`[runner-bridge] account switch restart failed: ${errorMessage(error)}`)
    }
  }

  async function dispatchCall(request: RunnerCallRequest): Promise<RunnerCallOutcome> {
    const name = request?.name
    const callId = request?.callId

    if (typeof name !== 'string' || !name || typeof callId !== 'string' || !callId) {
      throw new Error('runner:dispatch-call requires a tool name and call_id')
    }

    const bridge = ensureRunnerBridge()
    const args = request.args ?? {}

    if (!isJsonValue(args)) {
      return { status: 'failed', error: 'Runner arguments must contain JSON values' }
    }

    try {
      const result = await bridge.dispatch(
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

  async function cancelCall(callId: string): Promise<boolean> {
    const bridge = runnerBridge

    if (!bridge?.getStatus().wsServer?.connected) {
      return false
    }

    const reply = await bridge.dispatch(
      'calls.cancel',
      { call_id: callId },
      { timeoutMs: CLIENT_LIMITS.backendRequestTimeoutMs }
    )

    return reply.ok
  }

  function registerIpc(ipcMain: IpcMain): void {
    // 渲染层直调（窗口查询、点击预演、情境快照），不带 call_id，不记调用日志。
    ipcMain.handle(IPC.invoke.runnerInvoke, async (event, name: string, args?: Record<string, unknown>) => {
      assertSpriteHost(event.sender, options.getMainWindow(), 'runner:invoke')

      if (typeof name !== 'string' || !name) {
        throw new Error('runner:invoke requires a non-empty tool name')
      }

      const values = args ?? {}

      if (!isJsonValue(values)) {
        throw new Error('Runner arguments must contain JSON values')
      }

      return ensureRunnerBridge().dispatch('tools.execute', { args: values, name })
    })

    ipcMain.handle(
      IPC.invoke.runnerGetState,
      async (): Promise<DesktopRunnerState> => ({ phase: runnerBridge?.getStatus().phase ?? 'idle' })
    )
  }

  return {
    autoStart,
    autoStop,
    getBridge: () => runnerBridge,
    registerIpc,
    restartForCurrentSession,
    dispatchCall,
    cancelCall,
    onStatus: handler => {
      statusHandlers.add(handler)

      return () => statusHandlers.delete(handler)
    }
  }
}
