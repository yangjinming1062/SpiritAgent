import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { app, BrowserWindow, screen } from 'electron'

import { errorMessage } from '@runtime'

import {
  type RunningApplicationsState,
  type RunningApplicationWindow,
  sameRunningWindows
} from '../shared/desktop-applications'
import type { DesktopHost, DesktopHostOptions } from '../shared/desktop-host'
import { desktopMacos, desktopMacosAvailability, type DesktopMacosNative } from '../shared/desktop-macos'
import { validateMacosApplicationTarget } from '../shared/macos-application-target'
import { sameBounds } from '../shared/utils'

import { assertApplicationWindows, desktopSurfaces, isPhysicalRect } from './host/protocol'

const runFile = promisify(execFile)

async function listWindows(target: Electron.Rectangle) {
  const windows = await desktopMacos().listWindows(target)
  assertApplicationWindows(windows)

  return windows
}

export function createMacosDesktopHost(options: DesktopHostOptions): DesktopHost {
  let interaction = 0
  let bounds: Electron.Rectangle | null = null
  let overlay: BrowserWindow | null = null
  let timer: ReturnType<typeof setInterval> | undefined
  let querying: Promise<void> | null = null
  let lastState: ReturnType<DesktopMacosNative['surfaceState']> | undefined
  let permissionError: string | undefined
  let lastArea: Electron.Rectangle | undefined
  let hiddenForFullscreen = false
  let lastPermission: boolean | undefined
  let applications: RunningApplicationsState | undefined

  const availability = (): ReturnType<DesktopHost['availability']> => {
    const status = desktopMacosAvailability()

    return { supported: status.available, reason: status.reason }
  }

  const accessibility = (): ReturnType<DesktopHost['accessibility']> => {
    if (!availability().supported) {
      return { granted: false, requestable: false }
    }

    try {
      const granted = desktopMacos().accessibilityStatus()

      if (typeof granted !== 'boolean') {
        throw new Error('无效的权限状态')
      }

      permissionError = undefined

      return { granted, requestable: true }
    } catch (error) {
      const message = `无法确认辅助功能权限：${errorMessage(error)}`

      if (permissionError !== message) {
        options.log(message)
        permissionError = message
      }

      return { granted: false, requestable: false }
    }
  }

  function windowForHandle(handle: Buffer): BrowserWindow | null {
    return (
      BrowserWindow.getAllWindows().find(win => !win.isDestroyed() && win.getNativeWindowHandle().equals(handle)) ??
      null
    )
  }

  function currentArea(): Electron.Rectangle {
    if (!bounds) {
      throw new Error('桌面模式已结束。')
    }

    const display = screen.getDisplayMatching(bounds)

    if (!sameBounds(bounds, display.bounds) || !isPhysicalRect(display.workArea)) {
      throw new Error('交互屏已断开或布局已变化。')
    }

    return display.workArea
  }

  function reportApplications(windows: RunningApplicationWindow[], error: string | null = null): void {
    if (applications?.error === error && Array.isArray(windows) && sameRunningWindows(applications.windows, windows)) {
      return
    }

    if (error === null) {
      assertApplicationWindows(windows)
    }

    applications = { status: error === null ? 'ready' : 'unavailable', error, windows }
    options.onApplicationsChanged?.(applications)
  }

  function reportMissingAccessibility(): void {
    querying = null
    reportApplications(
      [],
      permissionError ?? '需要在系统设置的“隐私与安全性 → 辅助功能”中允许唤生，才能查看和操作运行窗口。'
    )
  }

  function refreshApplications(eligible: () => boolean, granted?: boolean): Promise<void> {
    const target = bounds

    if (!target || !eligible()) {
      return Promise.resolve()
    }

    if (!(granted ?? accessibility().granted)) {
      reportMissingAccessibility()

      return Promise.resolve()
    }

    if (querying) {
      return querying
    }

    // 发起方的交互资格只控制是否读取，窗口快照由当前宿主会话发布。
    const canPublish = (): boolean => {
      if (bounds !== target || querying !== task) {
        return false
      }

      if (!accessibility().granted) {
        reportMissingAccessibility()

        return false
      }

      return true
    }

    const task = (async () => desktopMacos().listWindows(target))()
      .then(windows => {
        if (canPublish()) {
          reportApplications(windows)
        }
      })
      .catch(error => {
        if (canPublish()) {
          reportApplications(applications?.windows ?? [], errorMessage(error))
        }
      })
      .finally(() => {
        if (querying === task) {
          querying = null
        }
      })

    querying = task

    return task
  }

  async function sample(): Promise<void> {
    if (!bounds || !overlay || overlay.isDestroyed()) {
      throw new Error('桌面窗口已失效。')
    }

    const area = currentArea()
    const state = desktopMacos().surfaceState(bounds)
    const { active, stageAvailable, fullscreen, spaceRevision } = state

    if (
      typeof active !== 'boolean' ||
      typeof stageAvailable !== 'boolean' ||
      typeof fullscreen !== 'boolean' ||
      !Number.isSafeInteger(spaceRevision) ||
      spaceRevision < 0
    ) {
      throw new Error('无效的桌面前台状态。')
    }

    if (fullscreen && overlay.isVisible()) {
      hiddenForFullscreen = true
      overlay.hide()
    } else if (!fullscreen && hiddenForFullscreen) {
      hiddenForFullscreen = false
      overlay.showInactive()
    }

    if (
      active !== lastState?.active ||
      stageAvailable !== lastState.stageAvailable ||
      fullscreen !== lastState.fullscreen ||
      spaceRevision !== lastState.spaceRevision
    ) {
      lastState = state
      options.onForegroundChanged?.(state)
    }

    if (!lastArea || !sameBounds(lastArea, area)) {
      lastArea = area
      options.onWorkAreaChanged?.(area)
    }

    const granted = accessibility().granted

    if (lastPermission !== granted) {
      lastPermission = granted
      options.onAccessibilityChanged?.()
    }

    await refreshApplications(() => bounds !== null, granted)
  }

  function poll() {
    const target = bounds

    void sample().catch(error => {
      if (target && target === bounds) {
        options.onFailure(`macOS 桌面状态读取失败：${errorMessage(error)}`)
      }
    })
  }

  async function stop(): Promise<void> {
    interaction += 1
    clearInterval(timer)
    timer = undefined
    bounds = null
    overlay = null
    querying = null
    hiddenForFullscreen = false
    lastState = undefined
    permissionError = undefined
    lastArea = undefined
    applications = undefined
    lastPermission = undefined

    app.removeListener('activate', poll)
    app.removeListener('browser-window-focus', poll)

    if (desktopMacosAvailability().available) {
      desktopMacos().reset()
    }
  }

  function assertOperation(epoch: number, eligible: () => boolean): Electron.Rectangle {
    if (epoch !== interaction || !bounds || !eligible()) {
      throw new Error('桌面已改变，请重新选择程序。')
    }

    if (!accessibility().granted) {
      throw new Error('请先在系统设置中授予唤生辅助功能权限。')
    }

    return bounds
  }

  return {
    availability,
    accessibility,
    requestAccessibility: () => {
      desktopMacos().requestAccessibility()
      poll()
    },
    start: async input => {
      input.signal?.throwIfAborted()

      if (bounds) {
        throw new Error('桌面模式已经启动。')
      }

      const { background, overlay: interactive } = desktopSurfaces(input)
      overlay = windowForHandle(interactive.handle)

      if (!overlay || !windowForHandle(background.handle)) {
        throw new Error('桌面窗口已失效。')
      }

      const target = { ...interactive.bounds }
      bounds = target

      try {
        desktopMacos().configureSurfaces(background.handle, interactive.handle)
        options.onSystemTrayChanged?.(null)
        await sample()
        input.signal?.throwIfAborted()

        if (bounds !== target) {
          throw new Error('桌面启动已取消。')
        }
      } catch (error) {
        if (bounds === target) {
          await stop()
        }

        throw error
      }

      timer = setInterval(poll, 1_000)
      timer.unref()
      app.on('activate', poll)
      app.on('browser-window-focus', poll)
    },
    stop,
    recover: async () => {
      await stop()

      return true
    },
    setPalette: async () => {},
    setTrayLayout: async () => {},
    setDockPreview: async () => {},
    focus: async (handle, eligible = () => true) => {
      const win = windowForHandle(handle)

      if (!bounds || !win || win !== overlay || !eligible()) {
        return false
      }

      app.focus({ steal: true })
      win.focus()
      win.moveTop()
      poll()

      return win.isFocused()
    },
    refreshApplications,
    cancelExternalInteraction: async () => {
      interaction += 1
      // 已进入系统的 AX 请求不能撤回；取消只隔离后续步骤并保留当前窗口身份。
      desktopMacos().cancelOperations()
    },
    activateExternal: async (id, allowRemote, eligible, continuation = eligible) => {
      const epoch = interaction
      const target = assertOperation(epoch, eligible)
      const windows = await listWindows(target)
      const win = windows.find(window => window.id === id)

      assertOperation(epoch, eligible)

      if (!win || (!win.onDesktopDisplay && !allowRemote)) {
        throw new Error('窗口已关闭、切换空间或不在交互屏，请重新选择。')
      }

      await desktopMacos().activateWindow(id, win.onDesktopDisplay ? null : currentArea())

      if (epoch === interaction && continuation()) {
        await refreshApplications(continuation)
      }
    },
    launchExternal: async (target, _appId, eligible, continuation = eligible) => {
      const operation = interaction

      const current = (): boolean => operation === interaction && bounds !== null && continuation()

      const { path: canonical } = await validateMacosApplicationTarget(target)

      if (!current() || !eligible()) {
        throw new Error('桌面已改变，请重新启动程序。')
      }

      currentArea()
      await runFile('/usr/bin/open', ['-a', canonical], { timeout: 5_000, maxBuffer: 65_536 })

      if (!current() || !accessibility().granted) {
        return
      }

      // 启动回执不代表窗口已经出现；有界等待且在用户继续操作后停止定位。
      const deadline = performance.now() + 5_000

      while (current() && performance.now() < deadline) {
        const windows = await listWindows(bounds!)

        let win: RunningApplicationWindow | undefined

        for (const item of windows) {
          if (
            item.target === canonical &&
            (!win ||
              (item.onDesktopDisplay !== win.onDesktopDisplay
                ? item.onDesktopDisplay
                : item.lastActive > win.lastActive))
          ) {
            win = item
          }
        }

        if (win && current()) {
          await desktopMacos().activateWindow(win.id, win.onDesktopDisplay ? null : currentArea())

          return
        }

        await new Promise(resolve => setTimeout(resolve, 200))
      }

      if (current()) {
        throw new Error('启动请求已提交，但未能确认应用窗口及其位置。')
      }
    },
    closeExternal: async (ids, eligible) => {
      const epoch = interaction
      const target = assertOperation(epoch, eligible)
      const windows = await listWindows(target)

      assertOperation(epoch, eligible)

      const local = new Set(windows.filter(win => win.onDesktopDisplay).map(win => win.id))

      if (!ids.length || !ids.every(id => local.delete(id))) {
        throw new Error('只能关闭交互屏中仍然存在的窗口。')
      }

      await desktopMacos().closeWindows(ids)
      await refreshApplications(() => epoch === interaction && eligible())
    },
    getJumpListTasks: async () => [],
    activateJumpListTask: async () => {
      throw new Error('当前系统不提供程序任务菜单。')
    }
  }
}
