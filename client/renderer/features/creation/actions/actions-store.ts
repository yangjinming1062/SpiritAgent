import { atom } from 'nanostores'

import { captureAuthScope } from '@/shared/lib/authed-api'
import { requestResource } from '@/shared/lib/resource-request'
import { registerStorageClearHandler } from '@/shared/lib/storage'
import type { ActionDefinition, ActionLibraryGroup } from '@protocol'

import type { ApiSchemas } from '../../../../../shared/api.generated'
import { confirmedActionDesign } from '../../../../../shared/described-input'
import { mergePagedRows, pageCursorTracker } from '../../../../../shared/paged-rows'
import { creationSubmitter } from '../creation-request'

import { refreshActionActivity } from './activity-store'

const submitCreation = creationSubmitter('da.actions.createRequests')

function createGroupState() {
  return {
    rows: atom<ActionDefinition[]>([]),
    loading: atom(false),
    loaded: atom(false),
    error: atom<string | null>(null),
    nextCursor: atom<string | null>(null),
    pages: 0,
    query: '',
    revision: 0
  }
}

export const actionGroups = {
  in_library: createGroupState(),
  not_in_library: createGroupState()
}

let epoch = 0

export async function refreshActions(
  query?: string,
  append = false,
  group: ActionLibraryGroup = 'in_library'
): Promise<void> {
  const scope = captureAuthScope()

  if (!scope) {
    return
  }

  const state = actionGroups[group]
  const search = query ?? state.query
  const sameQuery = search === state.query
  const previousCursor = state.nextCursor.get()

  if (append && (state.loading.get() || search !== state.query)) {
    return
  }

  const cursor = append ? state.nextCursor.get() : null

  if (append && !cursor) {
    return
  }

  if (!append) {
    // 刷新建立新快照，动作在分组间移动后不能继续使用旧分页游标。
    state.nextCursor.set(null)
  }

  if (!sameQuery) {
    state.rows.set([])
    state.nextCursor.set(null)
    state.loaded.set(false)
    state.pages = 0
  }

  state.query = search
  const revision = ++state.revision
  const currentEpoch = epoch
  const current = (): boolean => scope() && currentEpoch === epoch && revision === state.revision
  const requestedPages = append ? 1 : Math.max(1, state.pages)
  state.loading.set(true)

  try {
    let nextCursor = cursor
    let rows = append ? state.rows.get() : []
    let pages = 0
    const checkCursor = pageCursorTracker(cursor)

    do {
      const list = await requestResource('companion_actions.list_actions', {
        query: { group, query: search || undefined, cursor: nextCursor ?? undefined, limit: 50 }
      })

      if (!current()) {
        return
      }

      checkCursor(list.next_cursor, list.actions.length)
      rows = mergePagedRows(rows, list.actions)
      nextCursor = list.next_cursor
      pages += 1
    } while (nextCursor && pages < requestedPages)

    state.rows.set(rows)
    state.nextCursor.set(nextCursor)
    state.pages = append ? state.pages + pages : pages
    state.error.set(null)
  } catch (error) {
    if (current()) {
      if (!append && sameQuery) {
        state.nextCursor.set(previousCursor)
      }

      state.error.set(String(error))
    }
  } finally {
    if (current()) {
      state.loading.set(false)
      state.loaded.set(true)
    }
  }
}

/** 动作目录变化事件只作刷新触发。 */
export function onActionEvent(): void {
  void refreshActionGroups()
  void refreshActionActivity()
}

export async function refreshActionGroups(): Promise<void> {
  await Promise.all([
    refreshActions(undefined, false, 'in_library'),
    refreshActions(undefined, false, 'not_in_library')
  ])
}

export async function loadMoreActions(group: ActionLibraryGroup): Promise<void> {
  await refreshActions(undefined, true, group)
}

/** 整理一句描述：只产出草稿，不登记、不评审；客户端不解析 draft 结构。 */
export async function interpretAction(
  description: string,
  actionId?: string
): Promise<ApiSchemas['ActionInterpretation']> {
  return requestResource('companion_actions.interpret_action', { body: { description, action_id: actionId ?? null } })
}

/** 用户确认后才登记；同一份设计复用请求身份，重试不会产生第二个动作。 */
export async function createAction(draft: Record<string, unknown>): Promise<ActionDefinition> {
  const scope = captureAuthScope()
  const design = confirmedActionDesign(draft)

  const action = await submitCreation(draft, request_id =>
    requestResource('companion_actions.create_action', { body: { request_id, design } })
  )

  if (scope?.()) {
    await refreshActionGroups()
  }

  return action
}

export async function updateAction(
  actionId: string,
  draft: Record<string, unknown>,
  expectedUpdatedAt: string
): Promise<ActionDefinition> {
  const scope = captureAuthScope()

  const action = await requestResource('companion_actions.update_action', {
    path: { action_id: actionId },
    body: { design: confirmedActionDesign(draft), expected_updated_at: expectedUpdatedAt }
  })

  if (scope?.()) {
    await refreshActionGroups()
  }

  return action
}

export async function retryActionReview(action: ActionDefinition): Promise<void> {
  const scope = captureAuthScope()
  await requestResource('companion_actions.retry_review', {
    path: { action_id: action.id },
    body: { expected_updated_at: action.updated_at }
  })

  if (scope?.()) {
    await refreshActionGroups()
  }
}

export async function deleteAction(actionId: string): Promise<void> {
  const scope = captureAuthScope()
  await requestResource('companion_actions.delete_action', { path: { action_id: actionId } })

  if (scope?.()) {
    await refreshActionGroups()
  }
}

function resetActionsForAccount(): void {
  epoch += 1

  for (const state of Object.values(actionGroups)) {
    state.revision += 1
    state.query = ''
    state.pages = 0
    state.nextCursor.set(null)
    state.rows.set([])
    state.loading.set(false)
    state.loaded.set(false)
    state.error.set(null)
  }
}

registerStorageClearHandler(resetActionsForAccount)
