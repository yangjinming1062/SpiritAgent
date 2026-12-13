import { atom, computed } from 'nanostores'

import { captureAuthScope, refreshOnSignal } from '@/shared/lib/authed-api'
import { log } from '@/shared/lib/log'
import { requestResource } from '@/shared/lib/resource-request'
import { registerStorageClearHandler } from '@/shared/lib/storage'
import { notify } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'

import { orderedRows } from '../../../../../../shared/paged-rows'

import { fetchSceneDetail, loadSceneDetail } from './detail'
import { loadSceneLibrary } from './library'
import { cacheSceneDetails, detailCache, detailReads, type SceneAsset, sceneIO, validScene } from './state'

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

export const $sceneTaskLoadFailed = atom(false)

let pollTimer: ReturnType<typeof setTimeout> | undefined
let pollCount = 0
let taskListRead = 0

function schedulePoll(): void {
  if ($sceneTaskStatus.get() !== 'pending' && !$sceneRegenerating.get()) {
    clearTimeout(pollTimer)
    pollTimer = undefined
    pollCount = 0
    $sceneTaskSlow.set(false)

    return
  }

  if (pollTimer !== undefined) {
    return
  }

  const timer = setTimeout(
    async () => {
      if (++pollCount >= 40) {
        $sceneTaskSlow.set(true)
      }

      try {
        await hydrateScene()
      } finally {
        if (pollTimer === timer) {
          pollTimer = undefined
          schedulePoll()
        }
      }
    },
    $sceneTaskSlow.get() ? 14_000 : 3500
  )

  pollTimer = timer
}

function updateTasks(tasks: SceneAsset[]): void {
  $sceneTasks.set(tasks)
  schedulePoll()
}

function isSceneTask(scene: SceneAsset): boolean {
  return scene.status === 'pending' || scene.status === 'paused' || scene.regeneration?.status === 'pending'
}

export function updateSceneTask(scene: SceneAsset): void {
  const others = $sceneTasks.get().filter(task => task.id !== scene.id)
  updateTasks(isSceneTask(scene) ? [scene, ...others] : others)
}

const readTasks = refreshOnSignal(async current => {
  const read = ++sceneIO.nextRead
  const revision = sceneIO.revision
  const isCurrent = () => current() && revision === sceneIO.revision

  try {
    const state = await requestResource('companion_scenes.read_scene_state', { query: { tasks_only: true } })

    if (!isCurrent()) {
      return false
    }

    const tasks = state?.materials

    if (
      !orderedRows(tasks, validScene) ||
      !tasks.every(isSceneTask) ||
      state.generation_pending !==
        tasks.some(scene => scene.status === 'pending' || scene.regeneration?.status === 'pending')
    ) {
      throw new Error('Invalid scene task list')
    }

    $sceneTaskLoadFailed.set(false)

    // 较新的单项读取只覆盖对应环境，其他任务仍以本次账户快照为准。
    const merged = new Map(tasks.map(task => [task.id, task]))

    for (const [id, detail] of detailCache) {
      if ((detailReads.get(id) ?? 0) <= read) {
        continue
      }

      if (isSceneTask(detail)) {
        merged.set(id, detail)
      } else {
        merged.delete(id)
      }
    }

    const finishedTasks = $sceneTasks.get().filter(task => !merged.has(task.id))
    taskListRead = read
    updateTasks([...merged.values()])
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

    return isCurrent()
  } catch (error) {
    if (isCurrent()) {
      log.warn('scene', 'Could not refresh scene tasks', error)
      $sceneTaskLoadFailed.set(true)
    }

    return false
  }
})

export async function hydrateScene({ skipLibraryRefresh = false } = {}): Promise<boolean> {
  const scope = captureAuthScope()

  if (!scope) {
    return false
  }

  const ok = await readTasks()

  if (!scope()) {
    return false
  }

  return skipLibraryRefresh ? ok : (await loadSceneLibrary()) && ok
}

export async function refreshSceneStatus(sceneId: string): Promise<SceneAsset | null> {
  const scope = captureAuthScope()
  let detail = await fetchSceneDetail(sceneId)

  if (!scope?.() || !detail) {
    return null
  }

  if ((detailReads.get(sceneId) ?? 0) < taskListRead && isSceneTask(detail)) {
    // 更新的任务快照已移除此项；重新读取其终态，避免迟到的详情把它恢复为制作中。
    detail = await fetchSceneDetail(sceneId)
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
  sceneIO.revision++
  void hydrateScene()
}

registerStorageClearHandler(() => {
  taskListRead = 0
  $sceneTaskLoadFailed.set(false)
  updateTasks([])
})
