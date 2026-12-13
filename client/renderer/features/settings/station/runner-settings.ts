import { runnerApi } from '@/shared/platform/desktop'
import { currentAuthSessionId } from '@/shared/store/auth'
import { type RunnerConfigPatch, validRunnerSettings } from '@ipc/contracts'
import { awaitLocalIpc, retryLocalIpc } from '@runtime'

// 覆盖 Runner 配置握手和工具列表的全部重试。
export const APPLY_TIMEOUT_MS = 60_000

export async function readLocalSettings<T>(read: (session: string) => Promise<T>) {
  const session = currentAuthSessionId()

  if (!session) {
    throw new Error('Not signed in')
  }

  const result = await retryLocalIpc(
    () => read(session),
    () => currentAuthSessionId() === session
  )

  if (result === undefined) {
    throw new Error('Settings session changed')
  }

  return result
}

export function readRunnerSettings() {
  return readLocalSettings(async session => {
    const result = await runnerApi().runnerConfig.read(session)

    if (!result.ok) {
      throw new Error(result.error)
    }

    const { config } = result

    if (!config || !validRunnerSettings(config)) {
      throw new Error('Invalid runner preferences')
    }

    return config
  })
}

export async function saveRunnerSettings(changes: RunnerConfigPatch['changes']) {
  const authSessionId = currentAuthSessionId()

  if (!authSessionId) {
    throw new Error('Not signed in')
  }

  const result = await awaitLocalIpc(runnerApi().runnerConfig.patch({ authSessionId, changes }), APPLY_TIMEOUT_MS)

  if (result.ok !== true) {
    throw new Error(result.error)
  }
}
