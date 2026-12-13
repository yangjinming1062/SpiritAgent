import type { App } from 'electron'

import { errorMessage } from '@runtime'

interface AppQuitDeps {
  app: Pick<App, 'exit' | 'on' | 'quit'>
  cleanupShortcuts: () => void
  destroyTray: () => void
  flushConfig: () => Promise<void>
  flushLog: () => Promise<void>
  flushPlayback: () => Promise<void>
  stopAudioOutput: () => void
  log: (chunk: string) => void
  stopRunner: () => Promise<unknown>
  runnerStopTimeoutMs: number
  restoreDesktop: () => Promise<void>
}

async function waitForCleanup(task: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined

  try {
    return await Promise.race([
      task.then(() => true),
      new Promise<false>(resolve => {
        timer = setTimeout(() => resolve(false), ms)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

// 第一次退出先恢复系统桌面，重入只允许关闭窗口。所有 will-quit 都必须等待同一轮收尾。
export function installAppQuit(deps: AppQuitDeps) {
  let phase: 'running' | 'restoring' | 'closing' | 'stopping' = 'running'
  const { app, log } = deps

  async function run(name: string, task: () => unknown) {
    try {
      await task()
    } catch (error) {
      log(`[${name}] quit cleanup failed: ${errorMessage(error)}`)
    }
  }

  async function closeWindows() {
    // 覆盖宿主启动取消、停止、退出等待与恢复检查。超时后保留恢复记录。
    if (!(await waitForCleanup(run('desktop', deps.restoreDesktop), 90000))) {
      log('[desktop] quit restoration timed out')
    }

    await Promise.all([
      run('tray', deps.destroyTray),
      run('shortcuts', deps.cleanupShortcuts),
      run('audio-output', deps.stopAudioOutput)
    ])
    phase = 'closing'
    app.quit()
  }

  async function finish() {
    const tasks = Promise.all([
      run('runner-bridge', deps.stopRunner),
      run('voice-playback', deps.flushPlayback),
      run('config-sync', deps.flushConfig)
    ])

    if (!(await waitForCleanup(tasks, deps.runnerStopTimeoutMs + 1000))) {
      log('[quit] cleanup timed out before all tasks settled')
    }

    try {
      if (!(await waitForCleanup(deps.flushLog(), 1500))) {
        process.emitWarning('Desktop log flush timed out')
      }
    } catch (error) {
      process.emitWarning(`Desktop log flush failed: ${errorMessage(error)}`)
    } finally {
      app.exit(0)
    }
  }

  app.on('before-quit', event => {
    if (phase === 'closing') {
      return
    }

    event.preventDefault()

    if (phase === 'running') {
      phase = 'restoring'
      void closeWindows()
    }
  })

  app.on('will-quit', event => {
    event.preventDefault()

    if (phase === 'closing') {
      phase = 'stopping'
      void finish()
    }
  })

  // 常驻托盘，关窗不退出。
  app.on('window-all-closed', () => {})

  return { isQuitting: () => phase !== 'running' }
}
