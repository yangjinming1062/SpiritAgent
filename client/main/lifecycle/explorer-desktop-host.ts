import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

import type { RunningApplicationWindow } from '../shared/desktop-applications'
import type { DesktopHostOperations, DesktopHostOptions } from '../shared/desktop-host'
import { createSerialQueue } from '../shared/utils'

import { createExternalActivation } from './host/activation'
import { isValidJumpListTarget, isValidJumpListTaskReference, parseJumpListTasks } from './host/jump-list'
import { createHelperProcesses } from './host/process-monitor'
import {
  encodeHandle,
  encodeHostCommand,
  encodeWindow,
  isPhysicalRect,
  isRunningWindow,
  type PendingRequest
} from './host/protocol'

export function createExplorerDesktopHost(options: DesktopHostOptions): DesktopHostOperations {
  if (!path.isAbsolute(options.helperPath) || !path.isAbsolute(options.journalPath)) {
    throw new Error('Desktop helper and journal paths must be absolute')
  }

  const processes = createHelperProcesses({
    helperPath: options.helperPath,
    journalPath: options.journalPath
  })

  let state: 'idle' | 'starting' | 'prepared' | 'running' | 'stopping' = 'idle'
  let child: ChildProcessWithoutNullStreams | null = null
  let nextId = 0
  let heartbeating = false
  let generation = 0
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null
  const serialize = createSerialQueue()
  let failureReported = false
  let applicationsRevision = 0

  const pending = new Map<number, PendingRequest>()

  const activation = createExternalActivation({
    helperPath: options.helperPath,
    request,
    log: options.log,
    onWarning: options.onWarning,
    isCurrentHost: (host, hostGeneration) =>
      state === 'running' && generation === hostGeneration && child === host && !processes.exited(host) && !host.killed,
    exited: processes.exited,
    waitForExit: processes.waitForExit
  })

  function applicationsMessage(message: Record<string, unknown>): void {
    const { revision, windows, status, error } = message

    if (
      revision !== applicationsRevision + 1 ||
      (status !== 'ready' && status !== 'unavailable') ||
      (status === 'ready' ? error !== null : typeof error !== 'string' || !error) ||
      !Array.isArray(windows) ||
      (status === 'unavailable' && windows.length !== 0)
    ) {
      throw new Error('Desktop helper returned an invalid application snapshot')
    }

    const ids = new Set<string>()

    for (const window of windows as unknown[]) {
      if (!isRunningWindow(window) || ids.has(window.id)) {
        throw new Error('Desktop helper returned an invalid or duplicate application window')
      }

      ids.add(window.id)
    }

    applicationsRevision += 1
    options.onApplicationsChanged?.({
      status,
      error: typeof error === 'string' ? error : null,
      windows: windows as RunningApplicationWindow[]
    })
  }

  function startHeartbeat(): void {
    if (heartbeatTimer) {
      return
    }

    const currentGeneration = generation
    heartbeatTimer = setInterval(() => {
      if (heartbeating) {
        return
      }

      heartbeating = true

      void request({ command: 'heartbeat' }, 4_000)
        .catch(error => {
          if (currentGeneration === generation && state !== 'idle' && state !== 'stopping') {
            reportFailure(error instanceof Error ? error.message : String(error))
          }
        })
        .finally(() => {
          if (currentGeneration === generation) {
            heartbeating = false
          }
        })
    }, 2_000)
    heartbeatTimer.unref()
  }

  function clearHeartbeat(): void {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
  }

  function rejectPending(error: Error): void {
    for (const request of pending.values()) {
      clearTimeout(request.timer)
      request.reject(error)
    }

    pending.clear()
  }

  function reportFailure(reason: string): void {
    activation.clear()
    clearHeartbeat()
    rejectPending(new Error(reason))

    if (failureReported) {
      return
    }

    failureReported = true

    if (state === 'running' || state === 'prepared') {
      options.log(`Explorer desktop host failed: ${reason}`)
      options.onFailure(reason)
    }
  }

  async function request<T = void>(command: Record<string, unknown>, timeoutMs: number): Promise<T> {
    const process = child

    if (!process || processes.exited(process) || process.killed) {
      throw new Error('Desktop helper is not running')
    }

    const control = command.command === 'stop' || command.command === 'heartbeat'

    if ((failureReported && command.command !== 'stop') || (!control && pending.size >= 32)) {
      throw new Error('桌面宿主当前无法接收请求。')
    }

    nextId = (nextId % 0xffff_ffff) + 1
    const id = nextId
    const line = encodeHostCommand(command, id, Date.now() + timeoutMs)

    if (line === null) {
      throw new Error('桌面请求超过原生宿主的大小限制。')
    }

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        const reason = `Desktop helper ${String(command.command)} timed out`

        reject(new Error(reason))

        if (command.command === 'heartbeat' && process === child && state !== 'stopping') {
          process.kill()
          reportFailure(reason)
        }
      }, timeoutMs)

      timer.unref()
      pending.set(id, { reject, resolve: value => resolve(value as T), timer })
      process.stdin.write(line, error => {
        if (!error) {
          return
        }

        const waiting = pending.get(id)

        if (waiting) {
          pending.delete(id)
          clearTimeout(timer)
          waiting.reject(error)
        }
      })
    })
  }

  async function spawnHost(): Promise<void> {
    const currentGeneration = ++generation
    await new Promise<void>((resolve, reject) => {
      let ready = false

      const fail = (reason: string): void => {
        clearTimeout(timer)
        reject(new Error(reason))

        if (currentGeneration === generation) {
          reportFailure(reason)
        }
      }

      const timer = setTimeout(() => {
        fail('Desktop helper readiness timed out')

        if (currentGeneration === generation) {
          child?.kill()
        }
      }, 5_000)

      timer.unref()
      child = processes.launch('host', {
        failure: fail,
        close: (code, signal, stderr) =>
          fail(`Desktop helper exited (${code ?? signal ?? 'unknown'})${stderr ? `: ${stderr}` : ''}`),
        message: message => {
          if (currentGeneration !== generation) {
            return
          }

          if (message.event === 'host_ready' && !ready) {
            ready = true
            clearTimeout(timer)
            resolve()
          } else if (message.event === 'host_preparing') {
            if (state === 'starting') {
              startHeartbeat()
            }
          } else if (message.event === 'failure' && typeof message.reason === 'string') {
            fail(message.reason)
          } else if (
            message.event === 'foreground' &&
            typeof message.active === 'boolean' &&
            typeof message.stage_available === 'boolean' &&
            typeof message.fullscreen === 'boolean'
          ) {
            options.onForegroundChanged?.({
              active: message.active,
              stageAvailable: message.stage_available,
              fullscreen: message.fullscreen
            })
          } else if (message.event === 'warning' && typeof message.reason === 'string') {
            options.log(`[desktop] ${message.reason}`)

            if (message.notify !== false) {
              options.onWarning?.(message.reason)
            }
          } else if (message.event === 'applications') {
            applicationsMessage(message)
          } else if (message.event === 'external_focus') {
            activation.message(message)
          } else if (message.event === 'dock_preview_selected') {
            const { request_id: requestId, window_id: windowId } = message

            if (typeof requestId === 'number' && Number.isSafeInteger(requestId) && typeof windowId === 'string') {
              options.onDockPreviewSelected?.({ requestId, windowId })
            }
          } else if (message.event === 'work_area') {
            if (!isPhysicalRect(message.work_area)) {
              throw new Error('Desktop helper returned an invalid work area')
            }

            options.onWorkAreaChanged?.({ ...message.work_area })
          } else if (message.event === 'system_tray') {
            const tray = message.tray

            if (tray === null) {
              options.onSystemTrayChanged?.(null)
            } else {
              if (
                !tray ||
                typeof tray !== 'object' ||
                Array.isArray(tray) ||
                !('bounds' in tray) ||
                !isPhysicalRect(tray.bounds) ||
                !('visible' in tray) ||
                typeof tray.visible !== 'boolean'
              ) {
                throw new Error('Desktop helper returned an invalid system tray')
              }

              options.onSystemTrayChanged?.({ bounds: { ...tray.bounds }, visible: tray.visible })
            }
          } else if (
            Number.isInteger(message.id) &&
            typeof message.id === 'number' &&
            message.id > 0 &&
            typeof message.ok === 'boolean'
          ) {
            const waiting = pending.get(message.id)

            if (!waiting) {
              return
            }

            pending.delete(message.id)
            clearTimeout(waiting.timer)

            if (message.ok) {
              waiting.resolve(message.result)
            } else {
              waiting.reject(
                new Error(typeof message.reason === 'string' ? message.reason : 'Desktop helper command failed')
              )
            }
          } else {
            throw new Error('Desktop helper returned an unsupported message')
          }
        }
      })
    })
  }

  async function stopHost(): Promise<void> {
    activation.clear()
    clearHeartbeat()
    state = 'stopping'
    const process = child
    let stopError: unknown
    let confirmed = false

    if (process && !processes.exited(process)) {
      if (!process.killed) {
        try {
          await request({ command: 'stop' }, 10_000)
          confirmed = true
        } catch (error) {
          stopError = error
        }
      }

      if (!(await processes.waitForExit(process, 1_000))) {
        process.kill()

        if (!(await processes.waitForExit(process, 2_000))) {
          throw new Error('Desktop helper could not be stopped')
        }
      }
    }

    ++generation
    child = null
    heartbeating = false
    rejectPending(new Error('Desktop helper stopped'))
    state = 'idle'

    if ((process && (!confirmed || process.exitCode !== 0)) || existsSync(options.journalPath)) {
      if (stopError) {
        options.log('[desktop] 原生宿主停止结果未确认，开始检查系统恢复记录。' + String(stopError))
      }

      try {
        const restored = await processes.recoverJournal()
        options.log(`[desktop] 原生恢复检查完成，${restored ? '已按记录恢复系统桌面' : '没有待恢复记录'}。`)
      } catch (recoveryError) {
        if (!stopError) {
          throw recoveryError
        }

        const reason = stopError instanceof Error ? stopError.message : String(stopError)
        const recovery = recoveryError instanceof Error ? recoveryError.message : String(recoveryError)
        throw new Error(`${reason}; restoration: ${recovery}`)
      }
    } else if (process) {
      options.log('[desktop] Windows 宿主已停止，系统桌面恢复记录已清除。')
    }
  }

  return {
    setTrayLayout: (layout, eligible = () => true) => {
      const currentGeneration = generation

      return serialize(async () => {
        if (state !== 'running' || generation !== currentGeneration || !eligible()) {
          return
        }

        if (layout !== null && (!isPhysicalRect(layout.bounds) || !isPhysicalRect(layout.clip))) {
          throw new Error('无效系统托盘布局。')
        }

        await request({ command: 'set_tray_layout', layout }, 4_000)
      })
    },
    setDockPreview: async (layout, eligible = () => true) => {
      if (state !== 'running' || !eligible()) {
        return
      }

      if (layout && Buffer.byteLength(JSON.stringify(layout.windowIds)) > 60_000) {
        await request({ command: 'set_dock_preview', layout: null }, 1_000)
        throw new Error('运行窗口列表超过预览传输上限。')
      }

      await request(
        {
          command: 'set_dock_preview',
          layout: layout && {
            request_id: layout.requestId,
            anchor: layout.anchor,
            window_ids: layout.windowIds,
            expires_at: Date.now() + 650
          }
        },
        1_000
      )
    },
    setPalette: palette => {
      const currentGeneration = generation

      return serialize(async () => {
        if (state !== 'running' || generation !== currentGeneration) {
          return
        }

        await request({ command: 'set_palette', palette }, 4_000)
      })
    },
    focus: (handle, eligible = () => true) => {
      const currentGeneration = generation

      return serialize(async () => {
        if (state !== 'running' || generation !== currentGeneration) {
          throw new Error('Desktop focus requires the current running host')
        }

        if (!eligible()) {
          return false
        }

        await request({ command: 'focus', handle: encodeHandle(handle) }, 3_000)

        return true
      })
    },
    refreshApplications: eligible => {
      const currentGeneration = generation

      return serialize(async () => {
        if (state !== 'running' || generation !== currentGeneration || !eligible()) {
          throw new Error('桌面已改变，请重新选择程序。')
        }

        await request({ command: 'refresh_applications' }, 4_000)
      })
    },
    activateExternal: (windowId, allowRemote, eligible, continuation = eligible, previewRequestId) => {
      const currentGeneration = generation

      return serialize(async () => {
        if (state !== 'running' || generation !== currentGeneration || !eligible()) {
          throw new Error('桌面已改变，请重新选择窗口。')
        }

        await activation.activate(windowId, allowRemote, continuation, currentGeneration, child, previewRequestId)
      })
    },
    cancelExternalInteraction: () => {
      activation.clear()

      if (state !== 'running' || !child || processes.exited(child) || child.killed) {
        return Promise.resolve()
      }

      return request({ command: 'cancel_external_interaction' }, 3_000)
    },
    launchExternal: (target, appId, eligible, _continuation, sourceWindowIds) => {
      const currentGeneration = generation

      return serialize(async () => {
        if (state !== 'running' || generation !== currentGeneration || !eligible()) {
          throw new Error('桌面已改变，请重新打开程序。')
        }

        if (
          typeof target !== 'string' ||
          target.length < 1 ||
          target.length > 32_768 ||
          typeof appId !== 'string' ||
          appId.length < 1 ||
          appId.length > 32_768
        ) {
          throw new Error('无效程序目标。')
        }

        if (
          sourceWindowIds !== undefined &&
          (!Array.isArray(sourceWindowIds) ||
            sourceWindowIds.length === 0 ||
            sourceWindowIds.some(id => typeof id !== 'string' || id.length < 1 || id.length > 256))
        ) {
          throw new Error('无效的程序来源窗口。')
        }

        await request({ command: 'launch_external', target, app_id: appId, source_window_ids: sourceWindowIds }, 4_000)
      })
    },
    closeExternal: (windowIds, eligible) => {
      const currentGeneration = generation

      return serialize(async () => {
        if (state !== 'running' || generation !== currentGeneration || !eligible()) {
          throw new Error('桌面已改变，请重新选择窗口。')
        }

        await request({ command: 'close_external', window_ids: windowIds }, 3_000)
      })
    },
    getJumpListTasks: async (target, eligible) => {
      const currentGeneration = generation

      if (state !== 'running' || generation !== currentGeneration || !eligible()) {
        throw new Error('桌面已改变，请重新读取程序任务。')
      }

      if (!isValidJumpListTarget(target)) {
        throw new Error('无效程序目标。')
      }

      const result = await request<unknown>({ command: 'get_jump_list_tasks', target }, 5_000)

      if (state !== 'running' || generation !== currentGeneration || !eligible()) {
        throw new Error('桌面已改变，请重新读取程序任务。')
      }

      return parseJumpListTasks(result)
    },
    activateJumpListTask: (target, task, eligible) => {
      const currentGeneration = generation

      return serialize(async () => {
        if (state !== 'running' || generation !== currentGeneration || !eligible()) {
          throw new Error('桌面已改变，请重新执行程序任务。')
        }

        if (!isValidJumpListTarget(target) || !isValidJumpListTaskReference(task)) {
          throw new Error('无效程序任务。')
        }

        await request(
          {
            command: 'activate_jump_list_task',
            target,
            task_id: task.id,
            source_name: task.sourceName
          },
          5_000
        )
      })
    },
    recover: () =>
      serialize(async () => {
        if (state !== 'idle') {
          throw new Error('Desktop recovery requires an idle host')
        }

        return processes.recoverJournal()
      }),
    start: input =>
      serialize(async () => {
        if (process.platform !== 'win32') {
          throw new Error('Explorer desktop hosting is available on Windows only')
        }

        if (state !== 'idle') {
          throw new Error('Desktop host has already started')
        }

        if (processes.recoveryRunning()) {
          throw new Error('Previous desktop recovery helper has not stopped')
        }

        if (
          input.parentPid !== process.pid ||
          input.windows.length !== 2 ||
          input.windows.filter(window => window.role === 'background').length !== 1 ||
          input.windows.filter(window => window.role === 'overlay').length !== 1
        ) {
          throw new Error('Desktop host requires the current Electron process, one background and one overlay')
        }

        const windows = input.windows.map(encodeWindow)

        if (
          windows.some(
            window =>
              window.bounds.x !== windows[0].bounds.x ||
              window.bounds.y !== windows[0].bounds.y ||
              window.bounds.width !== windows[0].bounds.width ||
              window.bounds.height !== windows[0].bounds.height
          )
        ) {
          throw new Error('Desktop windows must share the interaction display')
        }

        state = 'starting'
        failureReported = false
        applicationsRevision = 0

        const cancel = (): void => {
          const reason: unknown = input.signal?.reason
          state = 'stopping'
          clearHeartbeat()
          rejectPending(reason instanceof Error ? reason : new Error('桌面准备已取消。'))
        }

        input.signal?.addEventListener('abort', cancel, { once: true })

        try {
          input.signal?.throwIfAborted()
          await spawnHost()
          input.signal?.throwIfAborted()
          await request(
            {
              command: 'prepare',
              parent_pid: input.parentPid,
              takeover: input.takeover,
              palette: input.palette,
              windows,
              work_area: input.workArea
            },
            30_000
          )
          input.signal?.throwIfAborted()
          state = 'prepared'
          const palette = (await input.beforeCommit?.()) ?? input.palette
          input.signal?.throwIfAborted()
          await request({ command: 'commit', palette }, 30_000)
          input.signal?.throwIfAborted()
          state = 'running'
          startHeartbeat()
        } catch (error) {
          try {
            await stopHost()
          } catch (cleanupError) {
            const reason = error instanceof Error ? error.message : String(error)
            const cleanup = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
            throw new Error(`${reason}; restoration: ${cleanup}`)
          }

          throw error
        } finally {
          input.signal?.removeEventListener('abort', cancel)
        }
      }),
    stop: () => serialize(stopHost)
  }
}
