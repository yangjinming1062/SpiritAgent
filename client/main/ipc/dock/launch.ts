import type { WebContents } from 'electron'

import type { DockTask } from '@ipc/contracts'

import type { ApplicationEligibility } from '../../shared/desktop-applications'
import type { DesktopJumpListTask, DesktopJumpListTaskReference } from '../../shared/desktop-jump-list'
import { createSerialQueue } from '../../shared/utils'

import { jumpListTaskIcon } from './icons'
import type { RunningDockApplication } from './running'

const JUMP_LIST_CACHE_SIZE = 16
const JUMP_LIST_TTL_MS = 30_000
const EMPTY_JUMP_LIST_TTL_MS = 5_000

interface CachedJumpList {
  current: () => boolean
  expiresAt: number
  tasks: Promise<DockTask[] | null>
  sources: Map<string, string>
}

interface JumpListSelection {
  task: DesktopJumpListTaskReference
  invalidate: () => void
}

export function createJumpListTaskReader(
  readTasks: (sender: WebContents, target: string) => Promise<DesktopJumpListTask[]>
) {
  const readSerial = createSerialQueue()
  const caches = new WeakMap<WebContents, Map<string, CachedJumpList>>()

  function read(sender: WebContents, target: string, current: () => boolean): Promise<DockTask[] | null> {
    const cache = caches.get(sender) ?? new Map<string, CachedJumpList>()
    caches.set(sender, cache)
    const key = target.toLowerCase()
    const previous = cache.get(key)
    cache.delete(key)

    if (previous && previous.expiresAt > performance.now() && previous.current()) {
      cache.set(key, previous)

      return previous.tasks
    }

    const sources = new Map<string, string>()

    const tasks = readSerial(async () => {
      if (!current()) {
        return null
      }

      const items = await readTasks(sender, target)
      const projected = current() ? await projectTasks(items) : null

      if (!projected || !current()) {
        return null
      }

      for (const { id, sourceName } of items) {
        sources.set(id, sourceName)
      }

      return projected
    })

    const entry = { current, expiresAt: Infinity, tasks, sources }
    cache.set(key, entry)

    const oldest = cache.keys().next().value

    if (cache.size > JUMP_LIST_CACHE_SIZE && oldest !== undefined) {
      cache.delete(oldest)
    }

    const discard = (): void => {
      if (cache.get(key) === entry) {
        cache.delete(key)
      }
    }

    void tasks.then(items => {
      if (items === null) {
        discard()
      } else {
        entry.expiresAt = performance.now() + (items.length ? JUMP_LIST_TTL_MS : EMPTY_JUMP_LIST_TTL_MS)
      }
    }, discard)

    return tasks
  }

  return {
    read,
    select: (sender: WebContents, target: string, id: string): JumpListSelection | undefined => {
      const entry = caches.get(sender)?.get(target.toLowerCase())

      if (!entry?.current()) {
        return undefined
      }

      // 展示缓存到期后，已经打开的菜单仍可按原来源复核任务。
      const sourceName = entry.sources.get(id)

      if (!sourceName) {
        return undefined
      }

      return {
        task: { id, sourceName },
        invalidate: () => {
          entry.sources.delete(id)
          entry.expiresAt = 0
        }
      }
    }
  }
}

interface ActivateOptions {
  application: RunningDockApplication | undefined
  allowRemote: boolean
  windowId?: string
  eligible: ApplicationEligibility
  ready: boolean
  activate: (windowId: string, allowRemote: boolean, eligible: ApplicationEligibility) => Promise<void>
}

export async function activateRunningApplication({
  application,
  allowRemote,
  windowId,
  eligible,
  ready,
  activate
}: ActivateOptions): Promise<boolean> {
  if (!ready) {
    return false
  }

  const window =
    windowId === undefined
      ? (application?.windows.find(item => item.onDesktopDisplay) ??
        (allowRemote ? application?.windows[0] : undefined))
      : application?.windows.find(item => item.id === windowId && item.onDesktopDisplay)

  if (!window) {
    if (windowId !== undefined) {
      throw new Error('窗口已关闭，请重新选择程序。')
    }

    return false
  }

  await activate(window.id, allowRemote && windowId === undefined && !window.onDesktopDisplay, eligible)

  return true
}

interface LaunchOptions {
  target: string
  identity: string
  eligible: ApplicationEligibility
  validateTarget: (target: string) => Promise<unknown>
  assertCurrentTarget?: () => void
  launch: (target: string, appId: string, eligible: ApplicationEligibility) => Promise<void>
}

export async function launchApplication({
  target,
  identity,
  eligible,
  validateTarget,
  assertCurrentTarget,
  launch
}: LaunchOptions): Promise<void> {
  await validateTarget(target)

  if (!eligible.current()) {
    throw new Error('桌面已改变，请重新选择程序。')
  }

  assertCurrentTarget?.()
  await launch(target, identity, eligible)
}

async function projectTasks(tasks: DesktopJumpListTask[]): Promise<DockTask[]> {
  return Promise.all(
    tasks.map(async task => {
      let icon: string | null = null

      try {
        icon = await jumpListTaskIcon(task.iconPath, task.iconIndex)
      } catch {
        /* 任务图标失败不影响任务执行。 */
      }

      return {
        id: task.id,
        title: task.title,
        ...(task.description ? { description: task.description } : {}),
        icon
      }
    })
  )
}
