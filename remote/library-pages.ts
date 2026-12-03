import { useCallback, useRef, useState } from 'react'

import { mergePagedRows, pageCursorTracker } from '../shared/paged-rows'

import { usePageState } from './page-state'

interface Page<Row> {
  rows: Row[]
  next_cursor: string | null
}

type Library<Row> = Page<Row> & { query: string }
const EMPTY_ROWS: never[] = []

/** 刷新重新读取已展开的页数，整段成功后再一起替换条目和游标。 */
export function useLibraryPages<Row extends { id: string }>(
  library: string,
  query: string,
  pageSize: number,
  group = ''
) {
  const [groups, setGroups] = useState<Record<string, Library<Row>>>({})
  const [limits, setLimits] = usePageState<Record<string, { query: string; pages: number }>>(
    `library.${library}.limits`,
    {}
  )
  const latest = useRef(groups)
  const savedLimits = useRef(limits)
  savedLimits.current = limits
  const visible = groups[group]?.query === query ? groups[group] : undefined

  const read = useCallback(
    async (append: boolean, fetchPage: (cursor: string | undefined, limit: number) => Promise<Page<Row>>) => {
      const saved = latest.current[group]
      const previous = saved?.query === query ? saved : undefined
      if (append && previous && !previous.next_cursor) {
        return previous
      }

      const rows: Row[] = []
      let cursor = append ? (previous?.next_cursor ?? null) : null
      const checkCursor = pageCursorTracker(cursor)
      const savedLimit = savedLimits.current[group]
      const pages = append ? 1 : savedLimit?.query === query ? savedLimit.pages : 1
      let remaining = pages * pageSize
      do {
        const limit = Math.min(remaining, 100)
        const page = await fetchPage(cursor ?? undefined, limit)
        rows.push(...page.rows)
        checkCursor(page.next_cursor, page.rows.length)
        cursor = page.next_cursor
        remaining -= page.rows.length
      } while (cursor && remaining > 0)
      return { query, rows: mergePagedRows(append && previous ? previous.rows : [], rows), next_cursor: cursor }
    },
    [group, pageSize, query]
  )

  const save = useCallback(
    (page: Library<Row>) => {
      latest.current = { ...latest.current, [group]: page }
      setGroups(latest.current)
      const savedLimit = savedLimits.current[group]
      const pages = Math.max(1, Math.ceil(page.rows.length / pageSize))
      if (savedLimit?.query !== page.query || savedLimit.pages !== pages) {
        const limits = { ...savedLimits.current, [group]: { query: page.query, pages } }
        savedLimits.current = limits
        setLimits(limits)
      }
    },
    [group, pageSize, setLimits]
  )

  return {
    rows: visible?.rows ?? EMPTY_ROWS,
    hasMore: Boolean(visible?.next_cursor),
    loaded: Boolean(visible),
    read,
    save
  }
}
