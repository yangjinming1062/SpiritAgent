import { atom, computed } from 'nanostores'

import { apiSucceeded, captureAuthScope } from '@/shared/lib/authed-api'
import { log } from '@/shared/lib/log'
import { authedResource } from '@/shared/lib/resource-request'
import { currentClearEpoch, registerStorageClearHandler } from '@/shared/lib/storage'
import { notify } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'

import { fetchSceneDetail, loadSceneDetail } from './detail'
import { loadSceneLibrary } from './library'
import { cacheSceneDetails, detailCache, detailReads, resolveScene, type SceneAsset, sceneIO } from './state'

export const $sceneTasks = atom<SceneAsset[]>([])
export const $pendingScene = computed($sceneTasks, tasks => tasks.find(scene => scene.status === 'pending') ?? null)
export const $sceneRegenerating = computed(
  $sceneTasks,
  tasks => tasks.find(scene => scene.regeneration?.status === 'pending') ?? null
)
export const $pausedScene = computed($sceneTasks, tasks => tasks.find(scene => scene.status === 'paused') ?? null)
export const $sceneTaskStatus = computed($pendingScene, scene =>
  !scene ? 'none' : scene.stage === 'waiting_upload' ? 'waiting_upload' : 'pending'
)
export const $sceneTaskSlow = atom(false)

const POLL_INTERVAL_MS = 3500
const SLOW_POLL_COUNT = 40

let pollTimer: ReturnType<typeof setInterval> | null = null
let pollCount = 0
let taskListRead = 0

/** 轮询只在存在待处理任务或重做时运行，慢速阶段降频但不停止。 */
function startPoll(): void {
  if (pollTimer !== null) {
    return
  }

  pollTimer = setInterval(() => {
    pollCount++

    if (pollCount > SLOW_POLL_COUNT) {
      $sceneTaskSlow.set(true)

      if (pollCount % 4 !== 0) {
        return
      }
    }

    void hydrateScene()
  }, POLL_INTERVAL_MS)
}

function stopPoll(): void {
  if (pollTimer !== null) {
    clearInterval(pollTimer)
  }

  pollTimer = null
  pollCount = 0
}

function updateTasks(tasks: SceneAsset[]): void {
  $sceneTasks.set(tasks)

  if ($sceneTaskStatus.get() === 'pending' || $sceneRegenerating.get()) {
    startPoll()
  } else {
    stopPoll()
    $sceneTaskSlow.set(false)
  }
}

function isSceneTask(scene: SceneAsset): boolean {
  return scene.status === 'pending' || scene.status === 'paused' || scene.regeneration?.status === 'pending'
}

export function updateSceneTask(scene: SceneAsset): void {
  const others = $sceneTasks.get().filter(task => task.id !== scene.id)
  updateTasks(isSceneTask(scene) ? [scene, ...others] : others)
}

export async function hydrateScene(options: { skipLibraryRefresh?: boolean } = {}): Promise<boolean> {
  const scope = captureAuthScope()

  if (!scope) {
    return false
  }

  const read = ++sceneIO.nextRead
  const request = ++sceneIO.stateRequest
  const epoch = currentClearEpoch()
  const isCurrent = (): boolean => scope() && request === sceneIO.stateRequest && epoch === currentClearEpoch()
  const result = await authedResource('companion_scenes.read_scene_state', { query: { tasks_only: true } })

  if (!apiSucceeded(result, 'scene', 'Scene state could not be loaded:') || !result.value) {
    return false
  }

  const state = result.value
  const stale = (): boolean => !isCurrent()

  if (stale()) {
    return false
  }

  try {
    const tasks = await Promise.all(state.materials.map(scene => resolveScene(scene)))

    if (stale()) {
      return false
    }

    // 较新的单项读取只覆盖对应环境，其他任务仍以本次账户快照为准。
    const current = new Map(tasks.map(task => [task.id, task]))

    for (const [id, detail] of detailCache) {
      if ((detailReads.get(id) ?? 0) <= read) {
        continue
      }

      if (isSceneTask(detail)) {
        current.set(id, detail)
      } else {
        current.delete(id)
      }
    }

    const finishedTasks = $sceneTasks.get().filter(task => !current.has(task.id))
    taskListRead = read
    updateTasks([...current.values()])
    cacheSceneDetails(tasks, read)

    await Promise.all(
      finishedTasks.map(async task => {
        const detail = await loadSceneDetail(task.id)

        if (!detail || !isCurrent()) {
          return
        }

        if (task.regeneration?.status === 'pending') {
          if (detail.regeneration?.status === 'ready') {
            notify({ kind: 'success', message: getStrings().living.toasts.sceneImageRegenerated })
          } else if (detail.regeneration?.status === 'failed') {
            notify({
              kind: 'warning',
              message: detail.regeneration.error || getStrings().living.toasts.sceneRegenerateFailed
            })
          }
        } else if (detail.status === 'ready') {
          notify({ kind: 'success', message: getStrings().living.toasts.sceneReady })
        }
      })
    )

    if (isCurrent() && !options.skipLibraryRefresh) {
      await loadSceneLibrary()
    }

    return isCurrent()
  } catch (error) {
    log.warn('scene', 'Scene hydration failed:', error)

    return false
  }
}

/** 刷新单个场景的最新状态；不等待场景列表或图片字节，业务错误交给页面显示。 */
export async function refreshSceneStatus(sceneId: string): Promise<SceneAsset | null> {
  const scope = captureAuthScope()
  let detail = await fetchSceneDetail(sceneId, 'defer')

  if (!scope?.() || !detail) {
    return null
  }

  if ((detailReads.get(sceneId) ?? 0) < taskListRead && isSceneTask(detail)) {
    // 更新的任务快照已移除此项；重新读取其终态，避免迟到的详情把它恢复为制作中。
    detail = await fetchSceneDetail(sceneId, 'defer')
  }

  if (!scope() || !detail) {
    return null
  }

  if ((detailReads.get(sceneId) ?? 0) > taskListRead) {
    updateSceneTask(detail)
  }

  return detail
}

export function onSceneEvent(): void {
  sceneIO.eventVersion += 1
  void hydrateScene()
}

registerStorageClearHandler(() => {
  taskListRead = 0
  updateTasks([])
})
