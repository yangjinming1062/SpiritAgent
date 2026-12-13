import { randomUUID } from 'node:crypto'
import path from 'node:path'

import { type BrowserWindow, dialog, type WebContents } from 'electron'
import log from 'electron-log/main'

import type { DockCatalog, DockEntry, DockPreviewRequest, DockState } from '@ipc/contracts'

import { CLIENT_LIMITS } from '../../shared/constants'
import type { ApplicationEligibility, RunningApplicationsState } from '../shared/desktop-applications'
import type { DesktopJumpListTask, DesktopJumpListTaskReference } from '../shared/desktop-jump-list'
import { desktopMacos } from '../shared/desktop-macos'
import type { MainIpc } from '../shared/ipc'
import { isMacosApplicationTarget, validateMacosApplicationTarget } from '../shared/macos-application-target'
import { createSerialQueue, sendToWindow } from '../shared/utils'

import { type CatalogApplication, createDesktopAppCatalog } from './desktop-app-catalog'
import { catalogSnapshot } from './dock/catalog'
import { applicationIcon } from './dock/icons'
import { activateRunningApplication, createJumpListTaskReader, launchApplication } from './dock/launch'
import {
  ApplicationIndex,
  type DockSelection,
  fileSelection,
  loadSavedEntries,
  sameApplicationTarget,
  type SavedDockEntry,
  saveEntries,
  targetIdentity,
  validateFileTarget
} from './dock/registry'
import { createRunningRegistry, type RunningDockApplication, windowsFor } from './dock/running'
import { type InstalledApplication, isPackagedAppTarget, isShellNamespaceTarget } from './windows-installed-apps'

type DockProjection = Pick<DockEntry, 'icon' | 'status' | 'error'>

interface ValidatedDockTarget {
  target: string
  name?: string
  iconPath?: string | null
}

export function registerDesktopDock(options: {
  ipcMain: MainIpc
  userData: string
  isDesktopSender: (sender: WebContents) => boolean
  getDesktopWindow: () => BrowserWindow | null
  getRunningApplications: () => RunningApplicationsState
  onRunningApplicationsChanged: (listener: (state: RunningApplicationsState) => void) => () => void
  captureEligibility: (sender: WebContents, interaction?: boolean) => ApplicationEligibility
  refreshApplications: (sender: WebContents) => Promise<void>
  setDockPreview: (sender: WebContents, request: DockPreviewRequest, windowIds: string[]) => Promise<void>
  activateExternal: (
    sender: WebContents,
    windowId: string,
    allowRemote: boolean,
    eligible: ApplicationEligibility,
    previewRequestId?: number
  ) => Promise<void>
  launchExternal: (
    sender: WebContents,
    target: string,
    appId: string,
    eligible: ApplicationEligibility,
    sourceWindowIds?: string[]
  ) => Promise<void>
  closeExternal: (sender: WebContents, windowIds: string[], eligible: ApplicationEligibility) => Promise<void>
  getJumpListTasks: (sender: WebContents, target: string) => Promise<DesktopJumpListTask[]>
  activateJumpListTask: (
    sender: WebContents,
    target: string,
    task: DesktopJumpListTaskReference,
    eligible: ApplicationEligibility
  ) => Promise<void>
}): void {
  let { entries, pinnedError } = loadSavedEntries(options.userData)
  let revision = 0
  let pinnedRevision = 0
  const serial = createSerialQueue()
  const jumpListTasks = createJumpListTaskReader(options.getJumpListTasks)
  const catalog = createDesktopAppCatalog()
  const projections = new Map<string, { identity: string; value: DockProjection | null }>()
  const running = createRunningRegistry()

  running.apply(options.getRunningApplications())
  let runtimeCatalog: Promise<CatalogApplication[]> | null = null
  let metadataTask: Promise<void> | null = null

  const assertSender = (sender: WebContents): void => {
    if (!options.isDesktopSender(sender) || !['win32', 'darwin'].includes(process.platform)) {
      throw new Error('Dock 仅允许桌面入口操作。')
    }
  }

  function findRunningApplication(id: string): RunningDockApplication | undefined {
    const entry = entries.find(item => item.id === id)

    return entry
      ? running.findTarget(projections.get(entry.target)?.identity ?? targetIdentity(entry.target))
      : running.values().find(item => item.id === id)
  }

  function withDockAction(
    sender: WebContents,
    eligible: ApplicationEligibility,
    action: () => Promise<void>
  ): Promise<void> {
    return serial(async () => {
      assertSender(sender)

      if (!eligible.current()) {
        throw new Error('桌面已改变，请重新选择程序。')
      }

      await action()
    })
  }

  async function refreshRunningApplications(
    sender: WebContents,
    eligible: ApplicationEligibility,
    allowTrustedLaunch = false
  ): Promise<void> {
    await options.refreshApplications(sender)

    if (!eligible.current()) {
      throw new Error('桌面已改变，请重新选择程序。')
    }

    const state = running.state()

    const launchWithoutWindows =
      allowTrustedLaunch &&
      process.platform === 'darwin' &&
      state.status === 'unavailable' &&
      !desktopMacos().accessibilityStatus()

    if (state.status !== 'ready' && !launchWithoutWindows) {
      throw new Error(state.error || '运行程序列表暂时不可用，请重试。')
    }
  }

  function withRunningApplications(
    sender: WebContents,
    eligible: ApplicationEligibility,
    action: () => Promise<void>,
    allowTrustedLaunch = false
  ): Promise<void> {
    return withDockAction(sender, eligible, async () => {
      await refreshRunningApplications(sender, eligible, allowTrustedLaunch)
      await action()
    })
  }

  async function requirePackagedApplication(target: string): Promise<InstalledApplication> {
    let item: InstalledApplication | null

    try {
      item = await catalog.findPackagedApplication(target)
    } catch (cause) {
      log.warn('[Dock] apps-folder application verification failed:', cause)
      throw new Error('Windows 应用列表读取失败，请重新扫描。', { cause })
    }

    if (!item) {
      throw Object.assign(new Error('程序已卸载或不可用，请重新选择程序。'), { code: 'ENOENT' })
    }

    return item
  }

  async function validateTarget(target: string): Promise<ValidatedDockTarget> {
    if (process.platform === 'darwin') {
      const application = await validateMacosApplicationTarget(target)

      return { target: application.path, name: application.name }
    }

    if (isPackagedAppTarget(target)) {
      return requirePackagedApplication(target)
    }

    if (!isShellNamespaceTarget(target)) {
      await validateFileTarget(target)
    }

    return { target }
  }

  async function validateSelection(selection: DockSelection): Promise<DockSelection> {
    const application = await validateTarget(selection.target)

    return { target: application.target, name: application.name || selection.name }
  }

  async function project(entry: SavedDockEntry): Promise<DockProjection> {
    let application: ValidatedDockTarget

    try {
      application = await validateTarget(entry.target)
    } catch (cause) {
      return {
        icon: null,
        status: (cause as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'invalid',
        error: cause instanceof Error ? cause.message : '程序不可用。'
      }
    }

    let icon: string | null = null

    try {
      icon = await applicationIcon(entry.target, application.iconPath)
    } catch {
      /* 图标失败保留程序启动能力。 */
    }

    return { icon, status: 'ready' }
  }

  function projection(entry: SavedDockEntry): DockProjection {
    let cached = projections.get(entry.target)

    if (!cached) {
      cached = { identity: targetIdentity(entry.target), value: null }
      projections.set(entry.target, cached)
      const current = cached
      void project(entry)
        .then(value => {
          if (projections.get(entry.target) === current) {
            current.value = value
            publishMetadata()
          }
        })
        .catch(error => log.warn('[Dock] application projection failed:', error))
    }

    return cached.value ?? { status: 'loading', icon: null }
  }

  function snapshot(): DockState {
    const registered = new ApplicationIndex<SavedDockEntry>()

    const pinned = entries.map(entry => {
      const base = projection(entry)
      const identity = projections.get(entry.target)?.identity ?? targetIdentity(entry.target)
      const application = running.findTarget(identity)
      registered.set(identity, entry)
      const windows = windowsFor(application)

      return { ...base, id: entry.id, name: entry.name, running: windows.length > 0, windows, canPin: false }
    })

    return {
      revision,
      pinnedRevision,
      pinnedError,
      entries: pinned,
      runningEntries: running
        .values()
        .filter(
          application =>
            application.windows.some(window => window.onDesktopDisplay) && !registered.find(application.key)
        )
        .map(application => ({
          id: application.id,
          name: application.name,
          icon: application.icon,
          status: 'ready',
          running: true,
          windows: windowsFor(application),
          canPin:
            application.target !== null &&
            (process.platform === 'darwin'
              ? isMacosApplicationTarget(application.target)
              : isPackagedAppTarget(application.target) ||
                (path.isAbsolute(application.target) && path.extname(application.target).toLowerCase() === '.exe'))
        })),
      runningStatus: running.state().status,
      runningError: running.state().error
    }
  }

  // 同帧内的图标只发布一次，用户操作与窗口状态变更仍即时发布。
  let metadataTimer: ReturnType<typeof setTimeout> | undefined

  function publishMetadata(): void {
    metadataTimer ??= setTimeout(publish, 16)
  }

  function publish(): DockState {
    clearTimeout(metadataTimer)
    metadataTimer = undefined
    revision += 1
    const state = snapshot()
    sendToWindow(options.getDesktopWindow(), 'spiritagent:dock:changed', state)

    return state
  }

  function enrichRunning(): void {
    if (metadataTask || running.state().status !== 'ready') {
      return
    }

    const pending = running.values().filter(application => !application.enriched)

    if (!pending.length) {
      return
    }

    runtimeCatalog ??= catalog.get().then(scan => scan.items)
    const scan = runtimeCatalog
    let failed = false

    for (const application of pending) {
      application.enriched = true
    }

    const isCurrent = (application: RunningDockApplication): boolean =>
      runtimeCatalog === scan && running.getByKey(application.key) === application && application.enriched

    metadataTask = (async () => {
      const items = new ApplicationIndex<CatalogApplication>()

      for (const item of await scan) {
        items.set(targetIdentity(item.target), item)
      }

      for (let index = 0; index < pending.length; index += 4) {
        let changed = false

        await Promise.all(
          pending.slice(index, index + 4).map(async application => {
            if (!isCurrent(application)) {
              return
            }

            const item = items.find(application.key)

            let icon: string | null = null

            try {
              icon = item
                ? ((await catalog.icons([item.id]))[item.id] ?? null)
                : application.target && !isPackagedAppTarget(application.target)
                  ? await applicationIcon(application.target)
                  : null
            } catch {
              /* 图标失败不影响窗口切换。 */
            }

            if (isCurrent(application)) {
              const name = item?.name || application.name

              if (application.name !== name || application.icon !== icon) {
                application.name = name
                application.icon = icon
                changed = true
              }
            }
          })
        )

        if (changed) {
          publishMetadata()
        }
      }
    })()
      .catch(error => {
        if (runtimeCatalog === scan) {
          runtimeCatalog = null
          failed = true
        }

        log.warn('[Dock] running application metadata failed:', error)
      })
      .finally(() => {
        if (runtimeCatalog !== scan) {
          for (const application of pending) {
            if (running.getByKey(application.key) === application) {
              application.enriched = false
            }
          }
        }

        metadataTask = null

        if (!failed) {
          enrichRunning()
        }
      })
  }

  options.onRunningApplicationsChanged(next => {
    if (running.apply(next)) {
      if (next.status === 'inactive' || next.status === 'loading') {
        runtimeCatalog = null
      }

      publish()
    }

    enrichRunning()
  })

  async function commit(next: SavedDockEntry[], refreshTarget?: string): Promise<DockState> {
    const changed =
      next.length !== entries.length ||
      next.some((entry, index) => {
        const previous = entries[index]

        return !previous || entry.id !== previous.id || entry.name !== previous.name || entry.target !== previous.target
      })

    if (!changed && !refreshTarget) {
      return snapshot()
    }

    if (changed) {
      await saveEntries(options.userData, next, pinnedError)
      pinnedError = false
    }

    entries = next
    const targets = new Set(next.map(entry => entry.target))

    for (const target of projections.keys()) {
      if (!targets.has(target) || target === refreshTarget) {
        projections.delete(target)
      }
    }

    if (changed) {
      pinnedRevision += 1
    }

    return publish()
  }

  async function add(selections: DockSelection[]): Promise<DockState> {
    if (selections.length > CLIENT_LIMITS.maxDockSelections) {
      throw new Error(`一次最多添加 ${CLIENT_LIMITS.maxDockSelections} 个程序。`)
    }

    const next = [...entries]
    const registered = new ApplicationIndex<DockSelection>()

    for (const entry of next) {
      registered.set(targetIdentity(entry.target), entry)
    }

    for (const original of selections) {
      const selection = await validateSelection(original)
      const identity = targetIdentity(selection.target)

      if (!registered.find(identity)) {
        registered.set(identity, selection)
        next.push({ id: randomUUID(), ...selection })
      }
    }

    return next.length === entries.length ? snapshot() : commit(next)
  }

  async function pickApplications(sender: WebContents, multiple: boolean): Promise<string[]> {
    assertSender(sender)
    const win = options.getDesktopWindow()

    if (!win) {
      throw new Error('桌面入口已关闭。')
    }

    const result = await dialog.showOpenDialog(
      win,
      process.platform === 'darwin'
        ? {
            defaultPath: '/Applications',
            properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
            filters: [{ name: '应用程序', extensions: ['app'] }]
          }
        : {
            properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
            filters: [{ name: '程序与快捷方式', extensions: ['exe', 'lnk'] }]
          }
    )

    assertSender(sender)

    return result.canceled ? [] : result.filePaths
  }

  function requireCatalogApplication(id: unknown): CatalogApplication {
    const item = typeof id === 'string' ? catalog.resolve(id) : null

    if (!item) {
      throw new Error('应用列表已更新，请重新选择。')
    }

    return item
  }

  function resolveCatalogSelection(id: unknown): DockSelection {
    const item = requireCatalogApplication(id)

    return { target: item.launchTarget, name: item.name }
  }

  async function catalogState(force: boolean, expectedRevision?: number): Promise<DockCatalog> {
    const current = !force && expectedRevision !== undefined ? catalog.current(expectedRevision) : null
    const scan = current ?? (force ? await catalog.refresh() : await catalog.get())
    runtimeCatalog = Promise.resolve(scan.items)

    if (force) {
      for (const entry of entries) {
        projections.delete(entry.target)
      }

      for (const application of running.values()) {
        application.enriched = false
      }

      publish()
    }

    enrichRunning()

    return catalogSnapshot(scan, entries)
  }

  function requireEntry(id: unknown): SavedDockEntry {
    const entry = typeof id === 'string' ? entries.find(item => item.id === id) : undefined

    if (!entry) {
      throw new Error('Dock 项目不存在。')
    }

    return entry
  }

  async function launchPinnedEntry(
    sender: WebContents,
    entry: SavedDockEntry,
    eligible: ApplicationEligibility
  ): Promise<void> {
    try {
      await launchApplication({
        target: entry.target,
        identity: targetIdentity(entry.target),
        eligible,
        validateTarget,
        launch: (target, appId, eligible) => options.launchExternal(sender, target, appId, eligible)
      })
    } catch (error) {
      // 移动或卸载后刷新状态，保留修复入口。
      if (isPackagedAppTarget(entry.target)) {
        await catalog.refresh()
      }

      projections.delete(entry.target)
      publish()
      throw error
    }
  }

  function requireRunningTarget(id: string): { application: RunningDockApplication; target: string } {
    const application = running.values().find(item => item.id === id)

    if (!application?.target || !application.windows.some(window => window.onDesktopDisplay)) {
      throw new Error('Dock 项目不存在。')
    }

    return { application, target: application.target }
  }

  async function runningSelection(key: string, fallback: DockSelection): Promise<DockSelection> {
    const scan = await catalog.get()
    const item = scan.items.find(item => sameApplicationTarget(targetIdentity(item.target), key))

    return item ? { target: item.launchTarget, name: item.name } : fallback
  }

  function taskTarget(id: string): { target: string; fallbackIcon: string | null } {
    const entry = entries.find(item => item.id === id)

    if (entry) {
      const projectionValue = projections.get(entry.target)

      return { target: projectionValue?.identity ?? targetIdentity(entry.target), fallbackIcon: projection(entry).icon }
    }

    const { application, target } = requireRunningTarget(id)

    return { target, fallbackIcon: application.icon }
  }

  async function repairTo(entry: SavedDockEntry, original: DockSelection): Promise<DockState> {
    const selection = await validateSelection(original)
    const identity = targetIdentity(selection.target)

    if (entries.some(item => item.id !== entry.id && sameApplicationTarget(targetIdentity(item.target), identity))) {
      throw new Error('该程序已在 Dock 中。')
    }

    return commit(
      entries.map(item => (item === entry ? { ...entry, ...selection } : item)),
      selection.target
    )
  }

  options.ipcMain.handle('spiritagent:dock:get-state', event => {
    assertSender(event.sender)

    return serial(() => {
      enrichRunning()

      return snapshot()
    })
  })
  options.ipcMain.handle('spiritagent:dock:catalog', (event, force: unknown, expectedRevision: unknown) => {
    assertSender(event.sender)

    if (
      expectedRevision !== undefined &&
      (typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision) || expectedRevision <= 0)
    ) {
      throw new Error('无效应用列表版本。')
    }

    return serial(() => catalogState(force === true, expectedRevision))
  })
  // 图标读取不进串行队列：批量读取耗时长，不应阻塞启动与增删排；期间重扫只会让个别条目回落默认图标。
  options.ipcMain.handle('spiritagent:dock:catalog-icons', (event, raw: unknown) => {
    assertSender(event.sender)

    if (!Array.isArray(raw) || !raw.every(item => typeof item === 'string')) {
      throw new Error('无效应用列表。')
    }

    return catalog.icons(raw)
  })
  options.ipcMain.handle('spiritagent:dock:add-from-catalog', (event, raw: unknown) => {
    assertSender(event.sender)

    if (!Array.isArray(raw) || !raw.every(item => typeof item === 'string')) {
      throw new Error('无效应用列表。')
    }

    return serial(async () => {
      assertSender(event.sender)
      const selections = raw.map(resolveCatalogSelection)

      return selections.length ? add(selections) : snapshot()
    })
  })
  options.ipcMain.handle('spiritagent:dock:add-from-files', event => {
    assertSender(event.sender)

    return serial(async () => {
      const paths = await pickApplications(event.sender, true)

      return paths.length ? add(paths.map(fileSelection)) : snapshot()
    })
  })
  options.ipcMain.handle('spiritagent:dock:repair-with-catalog', (event, entryId: unknown, catalogId: unknown) => {
    assertSender(event.sender)

    return serial(async () => {
      assertSender(event.sender)

      return repairTo(requireEntry(entryId), resolveCatalogSelection(catalogId))
    })
  })
  options.ipcMain.handle('spiritagent:dock:repair-with-files', (event, entryId: unknown) => {
    assertSender(event.sender)

    return serial(async () => {
      const entry = requireEntry(entryId)
      const [target] = await pickApplications(event.sender, false)

      return target ? repairTo(entry, fileSelection(target)) : snapshot()
    })
  })
  options.ipcMain.handle('spiritagent:dock:add-dropped', (event, raw: unknown) => {
    assertSender(event.sender)

    if (!Array.isArray(raw) || !raw.every(item => typeof item === 'string' && !isPackagedAppTarget(item))) {
      throw new Error('无效程序文件。')
    }

    return serial(() => {
      assertSender(event.sender)

      return add(raw.map(fileSelection))
    })
  })
  options.ipcMain.handle('spiritagent:dock:set-preview', (event, raw: unknown) => {
    assertSender(event.sender)

    if (process.platform !== 'win32' || !isDockPreviewRequest(raw)) {
      return
    }

    const windowIds =
      raw.layout && running.state().status === 'ready'
        ? windowsFor(findRunningApplication(raw.layout.entryId)).map(window => window.id)
        : []

    return options.setDockPreview(event.sender, raw, windowIds)
  })
  options.ipcMain.handle('spiritagent:dock:activate', (event, id: unknown, windowId: unknown, previewId: unknown) => {
    assertSender(event.sender)
    const eligible = options.captureEligibility(event.sender)

    if (
      typeof id !== 'string' ||
      (windowId !== undefined && typeof windowId !== 'string') ||
      (previewId !== undefined &&
        (process.platform !== 'win32' || typeof windowId !== 'string' || !isPreviewRequestId(previewId)))
    ) {
      throw new Error('无效程序或窗口。')
    }

    return withRunningApplications(
      event.sender,
      eligible,
      async () => {
        const application = findRunningApplication(id)
        const entry = entries.find(item => item.id === id)

        if (
          await activateRunningApplication({
            application,
            allowRemote: Boolean(entry),
            windowId,
            eligible,
            ready: running.state().status === 'ready',
            activate: (windowId, allowRemote, eligible) =>
              options.activateExternal(event.sender, windowId, allowRemote, eligible, previewId)
          })
        ) {
          return
        }

        if (!entry) {
          throw new Error('窗口已关闭，请重新选择程序。')
        }

        await launchPinnedEntry(event.sender, entry, eligible)
      },
      windowId === undefined && entries.some(entry => entry.id === id)
    )
  })
  options.ipcMain.handle('spiritagent:dock:activate-catalog', (event, id: unknown) => {
    assertSender(event.sender)
    const eligible = options.captureEligibility(event.sender)

    return withRunningApplications(
      event.sender,
      eligible,
      async () => {
        const item = requireCatalogApplication(id)
        const identity = targetIdentity(item.target)

        const assertCurrentTarget = (): void => {
          if (catalog.resolve(item.id) !== item || targetIdentity(item.launchTarget) !== identity) {
            throw new Error('应用列表已更新，请重新扫描后选择。')
          }
        }

        assertCurrentTarget()

        if (
          await activateRunningApplication({
            application: running.findTarget(identity),
            allowRemote: true,
            eligible,
            ready: running.state().status === 'ready',
            activate: (windowId, allowRemote, eligible) =>
              options.activateExternal(event.sender, windowId, allowRemote, eligible)
          })
        ) {
          return
        }

        await launchApplication({
          target: item.launchTarget,
          identity,
          eligible,
          validateTarget,
          assertCurrentTarget,
          launch: (target, appId, eligible) => options.launchExternal(event.sender, target, appId, eligible)
        })
      },
      true
    )
  })
  options.ipcMain.handle('spiritagent:dock:launch', (event, id: unknown) => {
    assertSender(event.sender)

    if (process.platform !== 'win32' || typeof id !== 'string') {
      throw new Error('无效程序。')
    }

    const eligible = options.captureEligibility(event.sender)

    return withDockAction(event.sender, eligible, async () => {
      const entry = entries.find(item => item.id === id)

      if (entry) {
        await launchPinnedEntry(event.sender, entry, eligible)

        return
      }

      await refreshRunningApplications(event.sender, eligible)

      const { application, target } = requireRunningTarget(id)
      const selection = await runningSelection(application.key, { target, name: application.name })

      const launchEligible: ApplicationEligibility = {
        current: () =>
          eligible.current() &&
          running.state().status === 'ready' &&
          running.getByKey(application.key) === application &&
          application.target === target &&
          application.windows.some(window => window.onDesktopDisplay),
        continuation: eligible.continuation
      }

      await launchApplication({
        target: selection.target,
        identity: application.key,
        eligible: launchEligible,
        validateTarget,
        assertCurrentTarget: () => {
          if (!sameApplicationTarget(targetIdentity(selection.target), application.key)) {
            throw new Error('程序已改变，请重新选择。')
          }
        },
        launch: (target, appId, eligible) => {
          const sourceWindowIds = application.windows.filter(window => window.onDesktopDisplay).map(window => window.id)

          return options.launchExternal(event.sender, target, appId, eligible, sourceWindowIds)
        }
      })
    })
  })
  options.ipcMain.handle('spiritagent:dock:tasks', async (event, id: unknown) => {
    assertSender(event.sender)
    const eligible = options.captureEligibility(event.sender, false)

    if (typeof id !== 'string') {
      throw new Error('无效程序。')
    }

    if (process.platform !== 'win32' || !eligible.current()) {
      return []
    }

    const { target } = taskTarget(id)

    // 外壳命名空间项没有可枚举的任务菜单。
    if (isShellNamespaceTarget(target)) {
      return []
    }

    const tasks = await jumpListTasks.read(event.sender, target, eligible.current)

    if (!tasks || !eligible.current()) {
      return []
    }

    const current = taskTarget(id)

    return current.target === target ? tasks.map(task => ({ ...task, icon: task.icon ?? current.fallbackIcon })) : []
  })
  options.ipcMain.handle('spiritagent:dock:activate-task', (event, id: unknown, taskId: unknown) => {
    assertSender(event.sender)
    const eligible = options.captureEligibility(event.sender)

    if (typeof id !== 'string' || typeof taskId !== 'string' || taskId.length < 1 || taskId.length > 512) {
      throw new Error('无效程序任务。')
    }

    if (process.platform !== 'win32') {
      throw new Error('此系统不支持程序任务。')
    }

    return serial(async () => {
      assertSender(event.sender)

      if (!eligible.current()) {
        throw new Error('桌面已改变，请重新执行程序任务。')
      }

      const { target } = taskTarget(id)
      const selection = jumpListTasks.select(event.sender, target, taskId)

      if (!selection) {
        throw new Error('Jump List 任务已失效，请重新打开菜单。')
      }

      try {
        await options.activateJumpListTask(event.sender, target, selection.task, eligible)
      } catch (error) {
        selection.invalidate()
        throw error
      }
    })
  })
  options.ipcMain.handle('spiritagent:dock:close-windows', (event, id: unknown, windowIds: unknown) => {
    assertSender(event.sender)
    const eligible = options.captureEligibility(event.sender)

    if (
      typeof id !== 'string' ||
      !Array.isArray(windowIds) ||
      !windowIds.length ||
      !windowIds.every(item => typeof item === 'string') ||
      new Set(windowIds).size !== windowIds.length
    ) {
      throw new Error('无效程序或窗口。')
    }

    return withRunningApplications(event.sender, eligible, async () => {
      const application = findRunningApplication(id)
      const currentIds = new Set(application?.windows.filter(item => item.onDesktopDisplay).map(item => item.id))

      if (!windowIds.every(windowId => currentIds.has(windowId))) {
        throw new Error('窗口已关闭或程序已改变，请重新选择。')
      }

      await options.closeExternal(event.sender, windowIds, eligible)
    })
  })
  options.ipcMain.handle('spiritagent:dock:pin', (event, runningId: unknown, beforeEntryId: unknown) => {
    assertSender(event.sender)
    const eligible = options.captureEligibility(event.sender, false)

    if (typeof runningId !== 'string' || (beforeEntryId !== undefined && typeof beforeEntryId !== 'string')) {
      throw new Error('无效程序或固定位置。')
    }

    return serial(async () => {
      assertSender(event.sender)
      await options.refreshApplications(event.sender)
      const application = running.values().find(item => item.id === runningId)
      const state = running.state()

      if (
        !application ||
        !application.target ||
        !application.windows.some(window => window.onDesktopDisplay) ||
        state.status !== 'ready'
      ) {
        throw new Error('程序已关闭或无法识别启动目标，请从应用列表选择。')
      }

      if (entries.some(entry => sameApplicationTarget(targetIdentity(entry.target), application.key))) {
        return snapshot()
      }

      const selection = await runningSelection(application.key, { target: application.target, name: application.name })
      const validated = await validateSelection(selection)

      if (
        !eligible.current() ||
        running.getByKey(application.key) !== application ||
        !application.windows.some(window => window.onDesktopDisplay)
      ) {
        throw new Error('桌面或程序已改变，请重新选择。')
      }

      const index =
        beforeEntryId === undefined ? entries.length : entries.findIndex(entry => entry.id === beforeEntryId)

      if (index < 0) {
        throw new Error('固定项目已改变，请重新拖动。')
      }

      const next = [...entries]
      next.splice(index, 0, { id: randomUUID(), ...validated })

      return commit(next)
    })
  })
  options.ipcMain.handle('spiritagent:dock:reorder', (event, raw: unknown) => {
    assertSender(event.sender)

    return serial(() => {
      assertSender(event.sender)

      if (!Array.isArray(raw) || raw.length !== entries.length || new Set(raw).size !== raw.length) {
        throw new Error('无效排序。')
      }

      const byId = new Map(entries.map(entry => [entry.id, entry]))

      const next = raw.map(id => {
        const entry = byId.get(id)

        if (!entry) {
          throw new Error('Dock 项目已改变。')
        }

        return entry
      })

      return commit(next)
    })
  })
  options.ipcMain.handle('spiritagent:dock:remove', (event, id: unknown) => {
    assertSender(event.sender)

    return serial(() => {
      assertSender(event.sender)

      const removed = requireEntry(id)

      return commit(entries.filter(entry => entry !== removed))
    })
  })
}

function isPreviewRequestId(raw: unknown): raw is number {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0
}

function isDockPreviewRequest(raw: unknown): raw is DockPreviewRequest {
  if (!raw || typeof raw !== 'object') {
    return false
  }

  const { epoch, requestId, layout } = raw as Partial<DockPreviewRequest>

  if (!Number.isSafeInteger(epoch) || !isPreviewRequestId(requestId)) {
    return false
  }

  if (layout === null) {
    return true
  }

  if (!layout || typeof layout.entryId !== 'string' || !layout.anchor || !layout.viewport) {
    return false
  }

  const { x, y, width, height } = layout.anchor

  return (
    [x, y, width, height, layout.viewport.width, layout.viewport.height].every(Number.isFinite) &&
    width > 0 &&
    height > 0 &&
    layout.viewport.width > 0 &&
    layout.viewport.height > 0
  )
}
