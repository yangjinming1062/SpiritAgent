import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

import { isRecord } from '../../../shared/is-record'
import type { DesktopHostOperations, DesktopHostOptions } from '../shared/desktop-host'
import { createSerialQueue } from '../shared/utils'

import { createExternalActivation } from './host/activation'
import { isValidJumpListTaskReference, parseJumpListTasks } from './host/jump-list'
import { createHelperProcesses } from './host/process-monitor'
import {
  assertApplicationWindows,
  desktopSurfaces,
  encodeHandle,
  encodeHostCommand,
  type HostCommand,
  isApplicationTarget,
  isHostIdentity,
  isPhysicalRect,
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

    assertApplicationWindows(windows)
    applicationsRevision += 1
    options.onApplicationsChanged?.({
      status,
      error: typeof error === 'string' ? error : null,
      windows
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

  async function request(command: HostCommand, timeoutMs: number): Promise<unknown> {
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

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        const reason = `Desktop helper ${command.command} timed out`

        reject(new Error(reason))

        if (command.command === 'heartbeat' && process === child && state !== 'stopping') {
          process.kill()
          reportFailure(reason)
        }
      }, timeoutMs)

      timer.unref()
      pending.set(id, { command: command.command, reject, resolve, timer })

      try {
        process.stdin.write(line, error => {
          if (error && pending.delete(id)) {
            clearTimeout(timer)
            reject(error)
          }
        })
      } catch (error) {
        pending.delete(id)
        clearTimeout(timer)
        reject(error)
      }
    })
  }

  function handleReply({ id, ok, reason, result }: Record<string, unknown>): void {
    if (
      typeof id !== 'number' ||
      !Number.isInteger(id) ||
      id <= 0 ||
      id > 0xffff_ffff ||
      typeof ok !== 'boolean' ||
      (ok ? result === undefined : typeof reason !== 'string' || !reason)
    ) {
      throw new Error('Desktop helper returned an invalid reply')
    }

    const waiting = pending.get(id)

    if (!waiting) {
      // 取消或超时的命令仍可能有迟到的回执。
      return
    }

    if (ok) {
      const hasValue = ['get_jump_list_tasks', 'activate_external', 'authorize_external_focus'].includes(
        waiting.command
      )

      if (
        (hasValue ? !isRecord(result) : result !== null) ||
        (waiting.command !== 'get_jump_list_tasks' && isRecord(result) && 'tasks' in result) ||
        (waiting.command === 'prepare' && !heartbeatTimer)
      ) {
        throw new Error('Desktop helper returned an unexpected command result')
      }
    }

    pending.delete(id)
    clearTimeout(waiting.timer)

    if (ok) {
      waiting.resolve(result)
    } else {
      waiting.reject(new Error(String(reason)))
    }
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

      child = processes.launch('host', {
        failure: fail,
        close: (code, signal, stderr) =>
          fail(`Desktop helper exited (${code ?? signal ?? 'unknown'})${stderr ? `: ${stderr}` : ''}`),
        message: message => {
          if (currentGeneration !== generation) {
            return
          }

          if (message.event === 'failure' && typeof message.reason === 'string' && message.reason) {
            fail(message.reason)
          } else if (!ready) {
            if (message.event !== 'host_ready') {
              throw new Error('Desktop helper sent data before readiness')
            }

            ready = true
            clearTimeout(timer)
            resolve()
          } else if (message.event === 'host_preparing') {
            if (state === 'stopping') {
              return
            }

            if (state !== 'starting' || heartbeatTimer || pending.get(nextId)?.command !== 'prepare') {
              throw new Error('Desktop helper sent an unexpected preparation event')
            }

            startHeartbeat()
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

            if (
              typeof requestId !== 'number' ||
              !Number.isSafeInteger(requestId) ||
              requestId < 1 ||
              !isHostIdentity(windowId)
            ) {
              throw new Error('Desktop helper returned an invalid preview selection')
            }

            options.onDockPreviewSelected?.({ requestId, windowId })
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
          } else if (message.event === undefined) {
            handleReply(message)
          } else {
            throw new Error('Desktop helper returned an unsupported message')
          }
        }
      })

      const timer = setTimeout(() => {
        fail('Desktop helper readiness timed out')

        if (currentGeneration === generation) {
          child?.kill()
        }
      }, 5_000)

      timer.unref()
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

  function interact(
    eligible: (() => boolean) | undefined,
    stale: string | undefined,
    run: () => Promise<unknown>
  ): Promise<void> {
    const expected = generation

    return serialize(async () => {
      if (state !== 'running' || generation !== expected || (eligible && !eligible())) {
        if (stale) {
          throw new Error(stale)
        }

        return
      }

      await run()
    })
  }

  return {
    setTrayLayout: (layout, eligible) =>
      interact(eligible, undefined, () => {
        if (layout !== null && (!isPhysicalRect(layout.bounds) || !isPhysicalRect(layout.clip))) {
          throw new Error('无效系统托盘布局。')
        }

        return request({ command: 'set_tray_layout', layout }, 4_000)
      }),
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
    setPalette: palette => interact(undefined, undefined, () => request({ command: 'set_palette', palette }, 4_000)),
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
    refreshApplications: eligible =>
      interact(eligible, '桌面已改变，请重新选择程序。', () => request({ command: 'refresh_applications' }, 4_000)),
    activateExternal: (windowId, allowRemote, eligible, continuation = eligible, previewRequestId) =>
      interact(eligible, '桌面已改变，请重新选择窗口。', () =>
        activation.activate(windowId, allowRemote, continuation, generation, child, previewRequestId)
      ),
    cancelExternalInteraction: async () => {
      activation.clear()

      if (state !== 'running' || !child || processes.exited(child) || child.killed) {
        return
      }

      await request({ command: 'cancel_external_interaction' }, 3_000)
    },
    launchExternal: (target, appId, eligible, _continuation, sourceWindowIds) =>
      interact(eligible, '桌面已改变，请重新打开程序。', () => {
        if (!isApplicationTarget(target) || !isApplicationTarget(appId)) {
          throw new Error('无效程序目标。')
        }

        if (
          sourceWindowIds !== undefined &&
          (!Array.isArray(sourceWindowIds) || sourceWindowIds.length === 0 || !sourceWindowIds.every(isHostIdentity))
        ) {
          throw new Error('无效的程序来源窗口。')
        }

        return request({ command: 'launch_external', target, app_id: appId, source_window_ids: sourceWindowIds }, 4_000)
      }),
    closeExternal: (windowIds, eligible) =>
      interact(eligible, '桌面已改变，请重新选择窗口。', () =>
        request({ command: 'close_external', window_ids: windowIds }, 3_000)
      ),
    getJumpListTasks: async (target, eligible) => {
      const currentGeneration = generation

      if (state !== 'running' || !eligible()) {
        throw new Error('桌面已改变，请重新读取程序任务。')
      }

      if (!isApplicationTarget(target)) {
        throw new Error('无效程序目标。')
      }

      const result = await request({ command: 'get_jump_list_tasks', target }, 5_000)

      if (state !== 'running' || generation !== currentGeneration || !eligible()) {
        throw new Error('桌面已改变，请重新读取程序任务。')
      }

      return parseJumpListTasks(result)
    },
    activateJumpListTask: (target, task, eligible) =>
      interact(eligible, '桌面已改变，请重新执行程序任务。', () => {
        if (!isApplicationTarget(target) || !isValidJumpListTaskReference(task)) {
          throw new Error('无效程序任务。')
        }

        return request(
          { command: 'activate_jump_list_task', target, task_id: task.id, source_name: task.sourceName },
          5_000
        )
      }),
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

        desktopSurfaces(input)

        const windows = input.windows.map(({ role, bounds, handle }) => ({
          role,
          bounds: { ...bounds },
          handle: encodeHandle(handle)
        }))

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

          if (failureReported) {
            throw new Error('Desktop helper failed during startup')
          }

          state = 'running'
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
