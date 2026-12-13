import { atom, computed } from 'nanostores'

import { registerStorageClearHandler, storedString } from '@/shared/lib/storage'
import { $locale } from '@/shared/store/locale'
import { getStrings } from '@/shared/strings'
import type { SessionInfo, SystemPresetSummary } from '@protocol'

import type { pageCursorTracker } from '../../../../../shared/paged-rows'
import { $chatSessionId, $companionSessionId } from '../chat-store'
import { sessionDisplayTitle } from '../preset-labels'

export type SessionSort = 'created' | 'messages' | 'recent'

const SESSION_SORTS: readonly SessionSort[] = ['recent', 'created', 'messages']
export const SESSION_SORT_KEY = 'da.companion.sessionSort'
export const TITLE_MAX_CHARS = 80

export const sessionTokens = { navigation: 0, presets: 0 }

export function isCompanionSession(session: null | SessionInfo | undefined): boolean {
  return session?.system_preset_id === 'companion'
}

interface ListStatus {
  advance?: ReturnType<typeof pageCursorTracker>
  cursor: string | null
  loading: boolean
  error?: string
  query?: string
}

function sessionList() {
  const status = atom<ListStatus>({ cursor: null, loading: false })
  const rows = atom<SessionInfo[]>([])
  registerStorageClearHandler(() => {
    rows.set([])
    status.set({ cursor: null, loading: false })
  })

  return { status, rows }
}

export const sessionLists = { sessions: sessionList(), search: sessionList(), archived: sessionList() }
export const $sessionNavigationError = atom<{ sessionId: string | null; error: string } | null>(null)
export const $sessionSort = atom<SessionSort>(parseSessionSort(storedString(SESSION_SORT_KEY)))
export const $sessionSearch = atom('')
export const $archiveOpen = atom(false)

// 系统预设元数据（不含 body，body 永远不下发到客户端）。预设体变更需后端重启，所以进程内缓存足够。
export const $systemPresets = atom<SystemPresetSummary[]>([])
export const $systemPresetsLoading = atom(false)
export const $systemPresetsFetched = atom(false)

function parseSessionSort(raw: null | string): SessionSort {
  return SESSION_SORTS.find(sort => sort === raw) ?? 'recent'
}

const lists = Object.values(sessionLists).map(list => list.rows)

export function findSessionInfo(sessionId: string): SessionInfo | undefined {
  for (const rows of lists) {
    const session = rows.get().find(item => item.id === sessionId)

    if (session) {
      return session
    }
  }
}

export const $currentSessionTitle = computed([$chatSessionId, $companionSessionId, ...lists, $locale], () => {
  const dict = getStrings()
  const sessionId = $chatSessionId.get()
  const info = sessionId && findSessionInfo(sessionId)

  return (
    (info && sessionDisplayTitle(dict, info)) ||
    (sessionId && sessionId === $companionSessionId.get()
      ? dict.conversation.sessionSidebar.systemSessionFallback
      : dict.chat.defaultSessionTitle)
  )
})

registerStorageClearHandler(() => {
  sessionTokens.presets++
  sessionTokens.navigation++
  $sessionNavigationError.set(null)
  $sessionSort.set('recent')
  $sessionSearch.set('')
  $archiveOpen.set(false)
  $systemPresets.set([])
  $systemPresetsFetched.set(false)
  $systemPresetsLoading.set(false)
})
