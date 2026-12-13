import { atom } from 'nanostores'

import { captureAuthScope, refreshOnSignal } from '@/shared/lib/authed-api'
import { log } from '@/shared/lib/log'
import { requestResource } from '@/shared/lib/resource-request'
import { registerStorageClearHandler } from '@/shared/lib/storage'
import { getStrings } from '@/shared/strings'
import { isActionComposerPreview } from '@ipc/contracts'
import type { ActionDefinition, ActionLibraryGroup } from '@protocol'

import { validLibraryPage } from '../../../../../shared/paged-rows'
import { isResourceId } from '../../../../../shared/resource-id'
import { creationSubmitter } from '../creation-request'

const submitCreation = creationSubmitter<ActionDefinition>('da.actions.createRequests')
const PAGE_SIZE = 50
const validDate = (value: string) => typeof value === 'string' && Number.isFinite(Date.parse(value))

function validAction(row: ActionDefinition): boolean {
  return (
    isResourceId(row?.id) &&
    [row.motion_description, row.review_reason].every(text => typeof text === 'string') &&
    typeof row.name === 'string' &&
    !!row.name.trim() &&
    validDate(row.updated_at) &&
    validDate(row.created_at) &&
    ['once', 'loop'].includes(row.clip_kind) &&
    Number.isSafeInteger(row.duration_seconds) &&
    row.duration_seconds > 0 &&
    ['subtle', 'normal', 'expressive'].includes(row.motion_intensity) &&
    Array.isArray(row.semantic_tags) &&
    ['user_requested', 'autonomous', 'preset'].includes(row.source) &&
    ['approved', 'rejected', 'deferred', 'reviewing', 'pending', 'failed'].includes(row.status)
  )
}

function checkedAction(row: ActionDefinition, id?: string) {
  if (!validAction(row) || (id !== undefined && id !== row.id)) {
    throw new Error(getStrings().actions.loadFailed)
  }

  return row
}

async function readPage(group: ActionLibraryGroup, search: string, cursor: string | null, limit: number) {
  const query = { group, query: search || undefined, cursor: cursor ?? undefined, limit }
  const page = await requestResource('companion_actions.list_actions', { query })

  if (
    !validLibraryPage(
      page,
      query,
      page.actions,
      row => validAction(row) && (row.status === 'approved') === (group === 'in_library')
    )
  ) {
    throw new Error('Invalid action list')
  }

  return page
}

type GroupState = {
  rows: ActionDefinition[]
  query: string
  nextCursor: string | null
  status: 'idle' | 'loading' | 'loaded' | 'error'
}

function actionGroup(group: ActionLibraryGroup) {
  const empty: GroupState = { rows: [], query: '', nextCursor: null, status: 'idle' }
  const state = atom(empty)
  let append = false

  const refresh = refreshOnSignal(async current => {
    const previous = state.get()
    let cursor = append ? previous.nextCursor : null
    const rows = append ? previous.rows.slice() : []
    const count = append ? 1 : Math.max(1, Math.ceil(previous.rows.length / PAGE_SIZE))

    try {
      for (let index = 0; index < count; index++) {
        const page = await readPage(group, previous.query, cursor, PAGE_SIZE)

        if (!current()) {
          return false
        }

        rows.push(...page.actions)
        cursor = page.next_cursor

        if (!cursor) {
          break
        }
      }

      state.set({ query: previous.query, rows, nextCursor: cursor, status: 'loaded' })

      return true
    } catch (error) {
      if (current()) {
        log.warn('actions', 'Could not load actions', error)
        state.set({ ...previous, status: 'error' })
      }

      return false
    }
  })

  registerStorageClearHandler(() => state.set(empty))

  function read(search = state.get().query, more = false) {
    const previous = state.get()

    if (
      !captureAuthScope() ||
      (more && (previous.status === 'loading' || !previous.nextCursor || search !== previous.query))
    ) {
      return Promise.resolve(false)
    }

    append = more

    if (search !== previous.query) {
      state.set({ ...empty, query: search, status: 'loading' })
    } else if (previous.status !== 'loading') {
      state.set({ ...previous, status: 'loading' })
    }

    return refresh()
  }

  return { state, read }
}

export const actionGroups = {
  in_library: actionGroup('in_library'),
  not_in_library: actionGroup('not_in_library')
}

type Attention = Pick<ActionDefinition, 'id' | 'status' | 'name'>
export const $actionActivity = atom<Attention[]>([])
export const $actionActivityFailed = atom(false)

export const refreshActionActivity = refreshOnSignal(async current => {
  let cursor: string | null = null
  const items: Attention[] = []

  try {
    do {
      const page = await readPage('not_in_library', '', cursor, 100)

      if (!current()) {
        return false
      }

      for (const { id, name, status } of page.actions) {
        if (status !== 'pending' && status !== 'reviewing') {
          items.push({ id, name, status })
        }
      }

      cursor = page.next_cursor
    } while (cursor)

    $actionActivity.set(items)
    $actionActivityFailed.set(false)

    return true
  } catch (error) {
    if (current()) {
      log.warn('actions', 'Could not load review activity', error)
      $actionActivityFailed.set(true)
    }

    return false
  }
})

registerStorageClearHandler(() => {
  $actionActivity.set([])
  $actionActivityFailed.set(false)
})

export function onActionEvent(): void {
  for (const group of Object.values(actionGroups)) {
    if (group.state.get().status !== 'idle') {
      void group.read()
    }
  }

  void refreshActionActivity()
}

export async function readAction(id: string) {
  const row = await requestResource('companion_actions.get_action', { path: { action_id: id } })

  return checkedAction(row, id)
}

export async function interpretAction(description: string, actionId?: string) {
  const result = await requestResource('companion_actions.interpret_action', {
    body: { description, action_id: actionId ?? null }
  })

  if (
    !isActionComposerPreview(result) ||
    (actionId
      ? !result.expected_updated_at || !validDate(result.expected_updated_at)
      : result.expected_updated_at !== null)
  ) {
    throw new Error(getStrings().studio.interpretFailed)
  }

  return result
}

export async function createAction(design: Record<string, unknown>) {
  const row = await submitCreation(design, async request_id =>
    checkedAction(await requestResource('companion_actions.create_action', { body: { request_id, design } }))
  )

  onActionEvent()

  return row
}

export async function updateAction(id: string, design: Record<string, unknown>, expected_updated_at: string) {
  const row = await requestResource('companion_actions.update_action', {
    path: { action_id: id },
    body: { design, expected_updated_at }
  })

  checkedAction(row, id)
  onActionEvent()

  return row
}

export async function retryActionReview(action: ActionDefinition) {
  const row = await requestResource('companion_actions.retry_review', {
    path: { action_id: action.id },
    body: { expected_updated_at: action.updated_at }
  })

  checkedAction(row, action.id)
  onActionEvent()
}

export async function deleteAction(id: string) {
  await requestResource('companion_actions.delete_action', { path: { action_id: id } })
  onActionEvent()
}
