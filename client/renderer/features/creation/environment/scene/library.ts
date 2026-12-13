import { captureAuthScope } from '@/shared/lib/authed-api'
import { log } from '@/shared/lib/log'
import { requestResource } from '@/shared/lib/resource-request'

import { validLibraryPage } from '../../../../../../shared/paged-rows'

import {
  $sceneHasMore,
  $sceneLibrary,
  $sceneLibraryStatus,
  $scenePage,
  $sceneQuery,
  $sceneTotal,
  cacheSceneDetails,
  detailCache,
  PAGE_SIZE,
  sceneIO,
  validScene
} from './state'

let pending: { current: () => boolean; promise: Promise<boolean> } | undefined

export async function hasScene(): Promise<boolean> {
  const query = { limit: 1 }
  const page = await requestResource('companion_scenes.scene_list_route', { query })

  if (!validLibraryPage(page, query, page.scenes, validScene)) {
    throw new Error('Invalid scene page')
  }

  return page.scenes.length > 0
}

export function loadSceneLibrary(query = $sceneQuery.get(), page = $scenePage.get()): Promise<boolean> {
  const scope = captureAuthScope()

  if (!scope) {
    return Promise.resolve(false)
  }

  if (query !== $sceneQuery.get()) {
    sceneIO.cursors = [undefined]
    $sceneTotal.set(0)
    page = 0
  } else if (page < 0 || !Number.isSafeInteger(page)) {
    page = 0
  } else if (page >= sceneIO.cursors.length) {
    page = $scenePage.get()
  }

  const changed = query !== $sceneQuery.get() || page !== $scenePage.get()

  if (!changed && pending?.current()) {
    return pending.promise
  }

  const read = ++sceneIO.nextRead
  const revision = sceneIO.revision
  const cursor = sceneIO.cursors[page]
  const current = (): boolean => scope() && revision === sceneIO.revision && pending?.current === current

  if (changed) {
    $sceneLibrary.set([])
    $sceneHasMore.set(false)
  }

  $sceneQuery.set(query)
  $scenePage.set(page)
  $sceneLibraryStatus.set('loading')

  const filters = { q: query, cursor, include_total: true, limit: PAGE_SIZE }

  const promise = requestResource('companion_scenes.scene_list_route', { query: filters })
    .then(value => {
      if (!current()) {
        return false
      }

      const { scenes, total, has_more, next_cursor } = value

      if (total === null || !validLibraryPage(value, filters, scenes, validScene)) {
        throw new Error('Invalid scene page')
      }

      if (!scenes.length && page > 0) {
        return loadSceneLibrary(query, page - 1)
      }

      cacheSceneDetails(scenes, read)
      $sceneLibrary.set(scenes.map(row => detailCache.get(row.id) ?? row))
      $sceneTotal.set(total)
      $sceneHasMore.set(has_more)
      sceneIO.cursors.length = page + 1

      if (next_cursor) {
        sceneIO.cursors.push(next_cursor)
      }

      $sceneLibraryStatus.set('loaded')

      return true
    })
    .catch(error => {
      if (current()) {
        log.warn('scene', 'Could not refresh scene library', error)
        $sceneLibraryStatus.set('error')
      }

      return false
    })
    .finally(() => {
      if (pending?.current === current) {
        pending = undefined
      }
    })

  pending = { current, promise }

  return promise
}
