import type { RunnerTools } from '../../../../shared/runner'

export interface DesktopActivity {
  category: 'ide' | 'music' | 'reader' | 'gaming' | 'browsing' | 'unknown' | null
  fullscreen: boolean | null
  available: boolean
}

export type DesktopRunnerStatusEvent =
  | { tools: RunnerTools; type: 'runner_ready' | 'running' }
  | { type: 'error' | 'stopped' | 'stopping' }

export type DesktopRunnerPhase = 'error' | 'idle' | 'running' | 'starting' | 'stopped' | 'stopping'

export interface DesktopRunnerState {
  phase: DesktopRunnerPhase
}

/** 模型派发的一次 Runner 工具调用，按 `callId` 查询、认领调用日志并可单独取消。 */
export interface RunnerCallRequest {
  args: Record<string, unknown>
  callId: string
  name: string
}

/** Runner 调用结局（PROTOCOL「调用日志与未知结果」）：`failed` 是 Runner 明确报告的工具失败或执行前拒绝；`not_executed` 是请求发出前 Runner 未连接；超时、取消、断连、他处持有与日志判定未知都归 `unknown`。 */
export type RunnerCallOutcome =
  | { error: string; status: 'failed' }
  | { result: unknown; status: 'completed' }
  | { status: 'not_executed' }
  | { status: 'unknown' }

export const TOOLSET_IDS = [
  'browser_automation',
  'file_operations',
  'terminal',
  'code_execution',
  'process_management',
  'memory',
  'web_tools',
  'messaging',
  'scheduled_tasks',
  'agent_delegation',
  'computer_use',
  'media_analysis',
  'system_awareness'
] as const

export type ToolsetId = (typeof TOOLSET_IDS)[number]

export interface ToolsetItem {
  enabled: boolean
  id: ToolsetId
  toolNames: string[]
}

export type SettingsSaveResult = { ok: true } | { ok: false; error: string }

export type ToolsetResult = { ok: true; toolsets: ToolsetItem[] } | { error?: string; ok: false }

export const RUNNER_DEFAULTS = {
  'terminal.env_type': 'local',
  'terminal.ssh.host': '',
  'terminal.ssh.port': 22,
  'terminal.ssh.user': '',
  'terminal.ssh.password': '',
  'terminal.ssh.key': '',
  'browser.allow_private_urls': false,
  'security.redact_secrets': true
}

export type RunnerSettings = typeof RUNNER_DEFAULTS

export function validRunnerSetting(key: string, value: unknown): boolean {
  if (key === 'terminal.env_type') {
    return value === 'local' || value === 'ssh'
  }

  if (key === 'terminal.ssh.port') {
    return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 65535
  }

  return Object.hasOwn(RUNNER_DEFAULTS, key) && typeof value === typeof Reflect.get(RUNNER_DEFAULTS, key)
}

export function validRunnerSettings(value: Record<string, unknown>): value is RunnerSettings {
  return Object.keys(RUNNER_DEFAULTS).every(key =>
    key === 'terminal.ssh.port' ? typeof value[key] === 'number' : validRunnerSetting(key, value[key])
  )
}

export interface RunnerConfigPatch {
  authSessionId: string
  changes: Partial<RunnerSettings> | { language: string }
}
