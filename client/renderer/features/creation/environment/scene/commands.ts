import { captureAuthScope } from '@/shared/lib/authed-api'
import { backendDetailMessage, isUncertainMutationIpc } from '@/shared/lib/ipc-error'
import { log } from '@/shared/lib/log'
import { requestResource } from '@/shared/lib/resource-request'
import { getStrings } from '@/shared/strings'

import type { ApiOperation } from '../../../../../../shared/api'

import { fetchSceneDetail } from './detail'
import { loadSceneLibrary } from './library'
import {
  $sceneCreationIssue,
  $sceneLibrary,
  $sceneMutationIssues,
  cacheSceneDetails,
  detailCache,
  detailReads,
  type SceneAsset,
  type SceneCreationIssue,
  type SceneCreationResult,
  sceneIO,
  type SceneMutationIssue,
  validScene
} from './state'
import { $pendingScene, $sceneRegenerating, $sceneTaskStatus, hydrateScene, updateSceneTask } from './sync'

function publishScene(row: SceneAsset): void {
  sceneIO.revision++
  cacheSceneDetails([row], ++sceneIO.nextRead)
  updateSceneTask(row)
  const entries = $sceneLibrary.get()

  if (entries.some(entry => entry.id === row.id)) {
    $sceneLibrary.set(entries.map(entry => (entry.id === row.id ? row : entry)))
  }
}

async function mutateSceneRow(
  sceneId: string,
  send: () => Promise<SceneAsset>,
  matches?: (row: SceneAsset) => boolean
): Promise<SceneAsset> {
  const scope = captureAuthScope()
  const fallback = getStrings().living.toasts.sceneRegenerateFailed
  let row: SceneAsset | null

  try {
    row = await send()
  } catch (error) {
    if (!scope?.() || !matches || !isUncertainMutationIpc(error)) {
      throw error
    }

    // 只核对有确定目标的操作，绝不重发生成或上传。
    row = await fetchSceneDetail(sceneId)

    if (!row || !matches(row)) {
      throw error
    }
  }

  if (!scope?.() || !validScene(row) || sceneId !== row.id || (matches && !matches(row))) {
    throw new Error(fallback)
  }

  publishScene(row)
  await hydrateScene()

  if (!scope()) {
    throw new Error(fallback)
  }

  return row
}

export async function inspectSceneCreationIssue(): Promise<boolean> {
  const previous = $sceneCreationIssue.get()
  const scope = captureAuthScope()

  if (!scope || previous?.outcome !== 'unknown') {
    return false
  }

  const issue = previous.inspected ? { ...previous, inspected: false } : previous
  $sceneCreationIssue.set(issue)

  try {
    const [stateRead, libraryRead] = await Promise.all([
      hydrateScene({ skipLibraryRefresh: true }),
      loadSceneLibrary('', 0)
    ])

    if (!scope() || issue !== $sceneCreationIssue.get() || !stateRead || !libraryRead) {
      return false
    }

    $sceneCreationIssue.set({ ...issue, inspected: true })

    return true
  } catch (error) {
    log.warn('scene', 'Scene creation inspection failed:', error)

    return false
  }
}

/** 只结束用户已核对的本地等待提醒；不推断提交结局，也不取消或重发制作。 */
export function finishSceneCreationWait(issue: SceneCreationIssue): void {
  if (issue === $sceneCreationIssue.get() && issue.outcome === 'unknown' && issue.inspected) {
    $sceneCreationIssue.set(null)
  }
}

/** 丢弃当前创建失败提醒（不含「结果未知」，未知必须先核对原任务）。 */
export function discardSceneCreationIssue(): void {
  if ($sceneCreationIssue.get()?.outcome === 'rejected') {
    $sceneCreationIssue.set(null)
  }
}

export function updateSceneMutationIssue(
  sceneId: string,
  update: (current: SceneMutationIssue | null) => SceneMutationIssue | null
): void {
  const issues = $sceneMutationIssues.get()
  const previous = issues[sceneId] ?? null
  const issue = update(previous)

  if (issue === previous) {
    return
  }

  const next = { ...issues }

  if (issue) {
    next[sceneId] = issue
  } else {
    delete next[sceneId]
  }

  $sceneMutationIssues.set(next)
}

export type SceneCreateInput = ApiOperation<'companion_scenes.create_scene'>['body']

async function submitSceneCreation(
  send: () => Promise<SceneAsset>,
  waitingSceneId?: string
): Promise<Exclude<SceneCreationResult, { kind: 'created' }> | { kind: 'created'; sceneId: string; row: SceneAsset }> {
  const status = $sceneTaskStatus.get()

  const canSubmitToTarget = waitingSceneId
    ? status === 'waiting_upload' && $pendingScene.get()?.id === waitingSceneId
    : status === 'none'

  if (
    sceneIO.submitting ||
    !canSubmitToTarget ||
    $sceneRegenerating.get() !== null ||
    $sceneCreationIssue.get()?.outcome === 'unknown'
  ) {
    return { kind: 'unavailable' }
  }

  const scope = captureAuthScope()

  if (!scope) {
    return { kind: 'unavailable' }
  }

  sceneIO.submitting = true
  $sceneCreationIssue.set(null)

  try {
    const row = await send()

    if (!scope()) {
      return { kind: 'unavailable' }
    }

    if (!validScene(row) || (waitingSceneId && waitingSceneId !== row.id)) {
      throw new Error('Invalid scene receipt')
    }

    publishScene(row)

    await hydrateScene()

    if (!scope()) {
      return { kind: 'unavailable' }
    }

    return { kind: 'created', sceneId: row.id, row }
  } catch (error) {
    if (scope()) {
      const issue: SceneCreationIssue = {
        kind: 'failed',
        message: backendDetailMessage(error, getStrings().living.toasts.sceneRegenerateFailed),
        outcome: isUncertainMutationIpc(error) ? 'unknown' : 'rejected',
        inspected: false
      }

      $sceneCreationIssue.set(issue)

      return issue
    }

    return { kind: 'unavailable' }
  } finally {
    if (scope()) {
      sceneIO.submitting = false
    }
  }
}

export function createScene(body: SceneCreateInput): Promise<SceneCreationResult> {
  return submitSceneCreation(
    () => requestResource('companion_scenes.create_scene', { body }),
    body.source === 'analysis' ? (body.scene_id ?? undefined) : undefined
  )
}

export async function prepareScenePrompt(
  input: ApiOperation<'companion_scenes.post_scene_prompt'>['body']
): Promise<SceneAsset> {
  const result = await submitSceneCreation(() => requestResource('companion_scenes.post_scene_prompt', { body: input }))

  if (result.kind !== 'created') {
    throw new Error(result.kind === 'failed' ? result.message : getStrings().living.toasts.sceneRegenerateFailed)
  }

  return result.row
}

export async function adoptSceneImage(image: { base64: string }, sceneId: string): Promise<void> {
  await mutateSceneRow(sceneId, () =>
    requestResource('companion_scenes.create_scene', {
      body: { source: 'analysis', scene_id: sceneId, image: image.base64 }
    })
  )
}

export function cancelSceneTask(sceneId: string): Promise<SceneAsset> {
  return mutateSceneRow(
    sceneId,
    () => requestResource('companion_scenes.post_scene_discard', { path: { scene_id: sceneId } }),
    row => row.status === 'cancelled' || row.regeneration?.status === 'cancelled'
  )
}

export async function deleteScene(sceneId: string): Promise<void> {
  const scope = captureAuthScope()
  const result = await requestResource('companion_scenes.delete_scene_route', { path: { scene_id: sceneId } })

  if (!scope?.() || result?.ok !== true) {
    throw new Error(getStrings().living.toasts.sceneDeleteFailed)
  }

  sceneIO.revision++
  detailCache.delete(sceneId)
  detailReads.delete(sceneId)
  cacheSceneDetails([], ++sceneIO.nextRead)
  $sceneLibrary.set($sceneLibrary.get().filter(entry => entry.id !== sceneId))
  await hydrateScene()
}

export function editScene(sceneId: string, title: string, description: string): Promise<SceneAsset> {
  return mutateSceneRow(
    sceneId,
    () =>
      requestResource('companion_scenes.scene_edit_route', {
        path: { scene_id: sceneId },
        body: { title, description }
      }),
    row => row.status === 'ready' && row.title === title.trim() && row.description === description.trim()
  )
}

export async function regenerateScene(sceneId: string): Promise<void> {
  await mutateSceneRow(sceneId, () =>
    requestResource('companion_scenes.post_scene_regenerate', { path: { scene_id: sceneId } })
  )
}

export function analyzeScene(sceneId: string): Promise<SceneAsset> {
  return mutateSceneRow(sceneId, () =>
    requestResource('companion_scenes.scene_analyze_route', { path: { scene_id: sceneId } })
  )
}
