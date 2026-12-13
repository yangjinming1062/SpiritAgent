import { RENDERER_LIMITS } from '@/shared/constants'
import { captureAuthScope, refreshOnSignal } from '@/shared/lib/authed-api'
import { readableError } from '@/shared/lib/ipc-error'
import { requestResource } from '@/shared/lib/resource-request'
import { persistString } from '@/shared/lib/storage'
import { getStrings } from '@/shared/strings'

import { pageCursorTracker } from '../../../../../shared/paged-rows'
import { isResourceId } from '../../../../../shared/resource-id'
import { $chatSessionId, setCompanionSessionId } from '../chat-store'

import {
  $archiveOpen,
  $sessionSearch,
  $sessionSort,
  isCompanionSession,
  SESSION_SORT_KEY,
  sessionLists,
  type SessionSort
} from './state'

export function setSessionSort(sort: SessionSort): void {
  if (sort === $sessionSort.get()) {
    return
  }

  $sessionSort.set(sort)
  persistString(SESSION_SORT_KEY, sort)
  void fetchSessions()
}

export const fetchSessions = (append = false) => load('sessions', append)
export const fetchArchived = (append = false) => load('archived', append)
export const runSessionSearch = (query: string, append = false) => load('search', append, query.trim())

export const refreshSessionLists = refreshOnSignal(async latest => {
  const search = $sessionSearch.get().trim()
  await Promise.all([
    load('sessions', false, undefined, latest),
    $archiveOpen.get() && load('archived', false, undefined, latest),
    search && load('search', false, search, latest)
  ])

  return latest()
})

async function load(
  kind: keyof typeof sessionLists,
  append: boolean,
  query?: string,
  latest?: () => boolean
): Promise<void> {
  const { status, rows } = sessionLists[kind]
  const previous = status.get()
  const cursor = append ? previous.cursor : null

  if (append && (!cursor || previous.loading || previous.query !== query)) {
    return
  }

  if (kind === 'search' && !query) {
    status.set({ loading: false, cursor: null })
    rows.set([])

    return
  }

  const authCurrent = captureAuthScope()

  if (!authCurrent) {
    return
  }

  const advance =
    append && previous.advance ? previous.advance : pageCursorTracker(null, getStrings().chat.nav.listFailed)

  const loading = { cursor, query, advance, loading: true }
  status.set(loading)

  if (previous.query !== query) {
    rows.set([])
  }

  const current = () => status.get() === loading && authCurrent() && (!latest || latest())

  try {
    const page = await requestResource('sessions.list_sessions', {
      query: {
        cursor,
        ...(kind === 'sessions'
          ? { order: $sessionSort.get() }
          : kind === 'archived'
            ? { archived: 'only', limit: RENDERER_LIMITS.sessionPageSize }
            : { q: query, archived: 'include' })
      }
    })

    if (!current()) {
      return
    }

    const { sessions, next_cursor, has_more } = page

    if (
      !Array.isArray(sessions) ||
      sessions.some(
        row =>
          !isResourceId(row?.id) ||
          typeof row.kind !== 'string' ||
          (row.title !== null && typeof row.title !== 'string') ||
          typeof row.archived !== 'boolean' ||
          typeof row.pinned !== 'boolean'
      ) ||
      has_more !== (next_cursor !== null)
    ) {
      throw new Error(getStrings().chat.nav.listFailed)
    }

    const ids = new Set(sessions.map(row => row.id))

    if (ids.size !== sessions.length) {
      throw new Error(getStrings().chat.nav.listFailed)
    }

    advance(next_cursor, sessions.length)
    let result = append ? [...rows.get().filter(row => !ids.has(row.id)), ...sessions] : sessions

    if (kind === 'sessions') {
      // 第一页可能没有当前会话。换排序时仍保留它，避免会话标题和入口消失。
      const id = $chatSessionId.get()
      const selected = id && !append && !ids.has(id) && rows.get().find(row => row.id === id)

      if (selected) {
        result = [...result, selected]
      }

      const companion = sessions.find(row => row.kind === 'special' && isCompanionSession(row))

      if (companion) {
        setCompanionSessionId(companion.id)
      }
    }

    rows.set(result)
    status.set({ cursor: next_cursor, advance, query, loading: false })
  } catch (error) {
    if (current()) {
      status.set({
        cursor,
        query,
        advance,
        loading: false,
        error: readableError(error, getStrings().chat.nav.listFailed).message
      })
    }
  } finally {
    if (status.get() === loading) {
      status.set({ ...previous, loading: false })
    }
  }
}
