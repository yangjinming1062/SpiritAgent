import { captureAuthScope } from '@/shared/lib/authed-api'
import { isUncertainMutationIpc } from '@/shared/lib/ipc-error'
import { log } from '@/shared/lib/log'
import { type ResourceArguments } from '@/shared/lib/resource-request'
import { currentClearEpoch } from '@/shared/lib/storage'
import { getStrings } from '@/shared/strings'
import type { DesktopApiOperationKey } from '@ipc/contracts'

import type { ApiOperation } from '../../../../../../shared/api'

import { loadSceneLibrary } from './library'
import {
  $sceneCreationIssue,
  $sceneMutationIssues,
  cacheSceneDetails,
  resolveScene,
  type SceneCreationIssue,
  type SceneCreationResult,
  sceneError,
  sceneIO,
  type SceneMutationIssue,
  sceneRequest,
  type SceneWire,
  toScene
} from './state'
import { $pendingScene, $sceneRegenerating, $sceneTaskStatus, hydrateScene, updateSceneTask } from './sync'

// 写操作回包后先登记详情顺序，再由同步服务刷新任务与列表；换号后丢弃迟到结果。
async function mutateSceneRow(request: () => Promise<SceneWire>): Promise<SceneWire> {
  const isCurrent = captureAuthScope()
  const row = await request()
  const read = ++sceneIO.nextRead

  if (!isCurrent?.()) {
    throw new Error(getStrings().living.toasts.sceneRegenerateFailed)
  }

  const scene = await resolveScene(row)

  if (!isCurrent()) {
    throw new Error(getStrings().living.toasts.sceneRegenerateFailed)
  }

  cacheSceneDetails([scene], read)
  await hydrateScene()

  if (!isCurrent()) {
    throw new Error(getStrings().living.toasts.sceneRegenerateFailed)
  }

  return row
}

async function mutate<K extends DesktopApiOperationKey>(
  operation: K,
  ...args: ResourceArguments<K>
): Promise<ApiOperation<K>['response']> {
  const epoch = currentClearEpoch()
  const value = await sceneRequest(operation, ...args)

  await hydrateScene()

  if (epoch !== currentClearEpoch()) {
    throw new Error(getStrings().living.toasts.sceneRegenerateFailed)
  }

  return value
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
  send: () => Promise<SceneWire>,
  waitingSceneId?: string
): Promise<Exclude<SceneCreationResult, { kind: 'created' }> | { kind: 'created'; sceneId: string; row: SceneWire }> {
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

  const epoch = currentClearEpoch()
  sceneIO.submitting = true
  $sceneCreationIssue.set(null)

  try {
    const row = await send()

    if (epoch === currentClearEpoch()) {
      updateSceneTask(toScene(row, row.url || ''))
    }

    await hydrateScene()

    if (epoch !== currentClearEpoch()) {
      return { kind: 'unavailable' }
    }

    return { kind: 'created', sceneId: row.id, row }
  } catch (error) {
    if (epoch === currentClearEpoch()) {
      const issue: SceneCreationIssue = {
        kind: 'failed',
        message: sceneError(error),
        outcome: isUncertainMutationIpc(error) ? 'unknown' : 'rejected',
        inspected: false
      }

      $sceneCreationIssue.set(issue)

      return issue
    }

    return { kind: 'unavailable' }
  } finally {
    if (epoch === currentClearEpoch()) {
      sceneIO.submitting = false
    }
  }
}

export function createScene(body: SceneCreateInput): Promise<SceneCreationResult> {
  return submitSceneCreation(
    () => sceneRequest('companion_scenes.create_scene', { body }),
    body.source === 'analysis' ? (body.scene_id ?? undefined) : undefined
  )
}

export async function prepareScenePrompt(
  input: ApiOperation<'companion_scenes.post_scene_prompt'>['body']
): Promise<SceneWire> {
  const result = await submitSceneCreation(() => sceneRequest('companion_scenes.post_scene_prompt', { body: input }))

  if (result.kind !== 'created') {
    throw new Error(result.kind === 'failed' ? result.message : getStrings().living.toasts.sceneRegenerateFailed)
  }

  return result.row
}

export async function adoptSceneImage(image: { base64: string }, sceneId?: string): Promise<string | null> {
  const result = await mutate('companion_scenes.create_scene', {
    body: {
      source: 'analysis',
      scene_id: sceneId ? sceneId : undefined,
      image: image.base64
    }
  })

  return result?.id ?? null
}

export async function cancelSceneTask(sceneId: string): Promise<SceneWire> {
  return mutateSceneRow(() => sceneRequest('companion_scenes.post_scene_discard', { path: { scene_id: sceneId } }))
}

export async function deleteScene(sceneId: string): Promise<void> {
  await mutate('companion_scenes.delete_scene_route', { path: { scene_id: sceneId } })
}

export async function editScene(sceneId: string, title: string, description: string): Promise<SceneWire> {
  return mutateSceneRow(() =>
    sceneRequest('companion_scenes.scene_edit_route', {
      path: { scene_id: sceneId },
      body: { title, description }
    })
  )
}

export async function regenerateScene(sceneId: string): Promise<void> {
  await mutateSceneRow(() => sceneRequest('companion_scenes.post_scene_regenerate', { path: { scene_id: sceneId } }))
}

export async function analyzeScene(sceneId: string): Promise<SceneWire> {
  return mutateSceneRow(() => sceneRequest('companion_scenes.scene_analyze_route', { path: { scene_id: sceneId } }))
}
