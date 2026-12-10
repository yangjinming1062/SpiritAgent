import { setTimeout as delay } from 'node:timers/promises'

import type { App } from 'electron'

import { errorMessage } from '@runtime'

const QUIT_CLEANUP_SLACK_MS = 1000

interface AppQuitDeps {
  app: Pick<App, 'exit' | 'on' | 'quit'>
  cleanupShortcuts: () => void
  destroyTray: () => void
  flushConfig: () => Promise<void>
  flushLog: () => void
  flushPlayback: () => Promise<void>
  stopAudioOutput: () => void
  log: (chunk: string) => void
  /** 停止 Runner；没有 Runner 时立即完成。 */
  stopRunner: () => Promise<unknown>
  runnerStopTimeoutMs: number
  restoreDesktop?: () => Promise<void>
}

export interface AppQuit {
  isQuitting: () => boolean
}

/** 先恢复原生桌面，再限时等待 Runner、播放状态和待上传配置收尾。 */
export function installAppQuit(deps: AppQuitDeps): AppQuit {
  let quitting = false
  let willQuitCleanupDone = false
  let desktopRestored = false
  let desktopRestoring = false

  deps.app.on('before-quit', event => {
    quitting = true

    if (deps.restoreDesktop && !desktopRestored) {
      event.preventDefault()

      if (!desktopRestoring) {
        desktopRestoring = true
        void deps
          .restoreDesktop()
          .catch(error => {
            deps.log(`[desktop] quit restoration failed: ${errorMessage(error)}`)
          })
          .finally(() => {
            desktopRestored = true
            deps.app.quit()
          })
      }

      return
    }

    deps.destroyTray()
    deps.cleanupShortcuts()
    deps.stopAudioOutput()

    deps.flushLog()
  })

  deps.app.on('will-quit', event => {
    if (willQuitCleanupDone) {
      return
    }

    willQuitCleanupDone = true
    event.preventDefault()

    void Promise.race([
      Promise.all([
        deps.stopRunner().catch(error => {
          deps.log(`[runner-bridge] quit cleanup failed: ${errorMessage(error)}`)
        }),
        deps.flushPlayback().catch(error => {
          deps.log(`[voice-playback] quit flush failed: ${errorMessage(error)}`)
        }),
        deps.flushConfig().catch(error => {
          deps.log(`[config-sync] quit flush failed: ${errorMessage(error)}`)
        })
      ]).then(() => true),
      delay(deps.runnerStopTimeoutMs + QUIT_CLEANUP_SLACK_MS, false, { ref: false })
    ]).then(finished => {
      if (!finished) {
        deps.log('[quit] cleanup timed out before all tasks settled')
      }

      deps.flushLog()
      deps.app.exit(0)
    })
  })

  deps.app.on('window-all-closed', () => {
    // 常驻托盘：关窗不退出；真正退出由托盘/菜单的 app.quit 驱动，这里不能再调 app.quit，否则重入清理并双跑 runner stop。
  })

  return {
    isQuitting: () => quitting
  }
}
