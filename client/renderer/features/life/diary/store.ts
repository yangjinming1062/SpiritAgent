import { atom, computed } from 'nanostores'

import { captureAuthScope, refreshOnSignal } from '@/shared/lib/authed-api'
import { log } from '@/shared/lib/log'
import { requestResource } from '@/shared/lib/resource-request'
import { registerStorageClearHandler } from '@/shared/lib/storage'

import type { ApiSchemas } from '../../../../../shared/api.generated'
import { isDiaryEntry } from '../../../../../shared/archive-search'
import { isResourceId } from '../../../../../shared/resource-id'

type DiaryEntry = ApiSchemas['DiaryEntryResponse']
export const $diaryByDate = atom<Record<string, DiaryEntry>>({})
export const $diaryLoading = atom(false)
export const $diaryUnreadIds = atom<ReadonlySet<string>>(new Set())
export const $diaryHasUnread = computed($diaryUnreadIds, ids => ids.size > 0)

let monthRequest = 0
let snapshot = 0
let applied = 0

function validIds(ids: unknown): ids is string[] {
  return Array.isArray(ids) && ids.every(isResourceId) && new Set(ids).size === ids.length
}

function checkedUnread(value: ApiSchemas['DiaryUnreadResponse']) {
  if (!validIds(value?.unread_diary_ids) || value.has_unread !== value.unread_diary_ids.length > 0) {
    throw new Error('Invalid unread diary state')
  }

  return value.unread_diary_ids
}

// 月份与未读列表共用回写顺序，回执和事件会让较早的快照失效。
function applyUnread(ids: string[], version = ++snapshot) {
  if (version < applied) {
    return false
  }

  applied = version
  $diaryUnreadIds.set(new Set(ids))

  return true
}

export const hydrateDiaryUnread = refreshOnSignal(async current => {
  const version = ++snapshot

  try {
    const ids = checkedUnread(await requestResource('companion_journal.get_diary_unread'))

    return current() && applyUnread(ids, version)
  } catch (error) {
    if (current()) {
      log.warn('journal', 'Unread diary refresh failed', error)
    }

    return false
  }
})

export async function markDiaryRead(ids: string[]): Promise<boolean> {
  const current = captureAuthScope()

  if (!current || !validIds(ids) || !ids.length) {
    return false
  }

  const version = ++snapshot
  applied = version

  try {
    const unread = checkedUnread(await requestResource('companion_journal.read_diary', { body: { diary_ids: ids } }))
    const confirmed = new Set(ids)

    if (unread.some(id => confirmed.has(id))) {
      throw new Error('Diary receipt did not mark the requested entries read')
    }

    if (!current()) {
      return false
    }

    if (version !== snapshot) {
      applyUnread([...$diaryUnreadIds.get()].filter(id => !confirmed.has(id)))
      void hydrateDiaryUnread()
    } else {
      applyUnread(unread)
    }

    return true
  } catch (error) {
    if (current()) {
      log.warn('journal', 'Diary read failed', error)
    }

    return false
  }
}

export function validDiaryEntries(entries: unknown, from?: string, to?: string): entries is DiaryEntry[] {
  if (!Array.isArray(entries)) {
    return false
  }

  const dates = new Set<string>()
  const ids = new Set<string>()

  for (const item of entries) {
    if (
      !isDiaryEntry(item) ||
      ids.has(item.id) ||
      dates.has(item.entry_date) ||
      (from && item.entry_date < from) ||
      (to && item.entry_date > to)
    ) {
      return false
    }

    ids.add(item.id)
    dates.add(item.entry_date)
  }

  return true
}

export async function hydrateDiary(query: { from: string; to: string }): Promise<boolean> {
  const current = captureAuthScope()

  if (!current) {
    return false
  }

  const request = ++monthRequest
  const before = $diaryByDate.get()
  const version = ++snapshot
  $diaryLoading.set(true)

  try {
    const page = await requestResource('companion_journal.get_diary', { query })

    if (!current() || request !== monthRequest) {
      return false
    }

    const { from, to } = query

    if (!validDiaryEntries(page?.entries, from, to) || !validIds(page.unread_diary_ids)) {
      throw new Error('Invalid diary page')
    }

    // 相同日期在请求期间收到的实时条目优先。
    const latest = $diaryByDate.get()
    const next = { ...latest }

    for (const date in before) {
      if (date >= from && date <= to && latest[date] === before[date]) {
        delete next[date]
      }
    }

    for (const item of page.entries) {
      if (latest[item.entry_date] === before[item.entry_date]) {
        next[item.entry_date] = item
      }
    }

    $diaryByDate.set(next)
    applyUnread(page.unread_diary_ids, version)

    return true
  } catch (error) {
    if (current() && request === monthRequest) {
      log.warn('journal', 'Diary month refresh failed', error)
    }

    return false
  } finally {
    if (current() && request === monthRequest) {
      $diaryLoading.set(false)
    }
  }
}

export function onJournalEvent({ type, payload }: { payload?: unknown; type: string }) {
  if (type === 'companion.diary.created' && isDiaryEntry(payload)) {
    $diaryByDate.set({ ...$diaryByDate.get(), [payload.entry_date]: payload })
  } else if (type !== 'companion.diary.read') {
    return
  }

  applied = ++snapshot
  void hydrateDiaryUnread()
}

registerStorageClearHandler(() => {
  monthRequest++
  applyUnread([])
  $diaryByDate.set({})
  $diaryLoading.set(false)
})
