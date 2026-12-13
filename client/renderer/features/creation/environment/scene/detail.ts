import { captureAuthScope } from '@/shared/lib/authed-api'
import { backendDetailMessage } from '@/shared/lib/ipc-error'
import { log } from '@/shared/lib/log'
import { requestResource } from '@/shared/lib/resource-request'
import { getStrings } from '@/shared/strings'

import { cacheSceneDetails, detailReads, type SceneAsset, sceneIO, validScene } from './state'

export async function fetchSceneDetail(sceneId: string): Promise<SceneAsset | null> {
  const scope = captureAuthScope()

  if (!scope) {
    return null
  }

  const read = ++sceneIO.nextRead
  const revision = sceneIO.revision
  const current = () => scope() && revision === sceneIO.revision && read >= (detailReads.get(sceneId) ?? -1)

  try {
    const row = await requestResource('companion_scenes.scene_detail_route', { path: { scene_id: sceneId } })

    if (!current()) {
      return null
    }

    if (!validScene(row) || row.id !== sceneId) {
      throw new Error('Invalid scene detail')
    }

    cacheSceneDetails([row], read)

    return row
  } catch (error) {
    if (!current()) {
      return null
    }

    throw new Error(backendDetailMessage(error, getStrings().living.toasts.sceneStatusRefreshFailed), { cause: error })
  }
}

export async function loadSceneDetail(sceneId: string): Promise<SceneAsset | null> {
  try {
    return await fetchSceneDetail(sceneId)
  } catch (error) {
    log.warn('scene', 'Scene detail could not be loaded:', error)

    return null
  }
}
