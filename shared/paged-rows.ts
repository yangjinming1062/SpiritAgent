import { compareResourceIds, isResourceId } from './resource-id'

/** 每次读取单独记录经过的服务端游标，避免恢复阅读位置时重复请求同一页。 */
export function pageCursorTracker(initial: string | null, message = '分页结果未能继续，请刷新后重试') {
  const seen = new Set(initial === null ? [] : [initial])
  return (next: string | null, count: number): void => {
    if (next !== null) {
      if (typeof next !== 'string' || !next.trim() || count === 0 || seen.has(next)) {
        throw new Error(message)
      }
      seen.add(next)
    }
  }
}

/** 游标页可能因条目更新而重叠，保留先显示的条目和顺序。 */
export function mergePagedRows<Row extends { id: string }>(leading: Row[], trailing: Row[]): Row[] {
  const rows = [...leading]
  const ids = new Set(leading.map(row => row.id))
  for (const row of trailing) {
    if (!ids.has(row.id)) {
      rows.push(row)
      ids.add(row.id)
    }
  }
  return rows
}

type Page = { limit: number; has_more: boolean; next_cursor: string | null; total?: number | null }
type Query = { limit?: number; cursor?: string | null; include_total?: boolean }

// 素材库按 ID 倒序，游标恰为本页最后一项。总数可能在翻页期间变化。
export function orderedRows<T extends { id: string }>(
  rows: T[],
  valid: (row: T) => boolean,
  before?: string | null
): boolean {
  if (!Array.isArray(rows)) {
    return false
  }
  for (const row of rows) {
    if (!isResourceId(row?.id) || (before && compareResourceIds(row.id, before) >= 0) || !valid(row)) {
      return false
    }
    before = row.id
  }
  return true
}

export function validLibraryPage<T extends { id: string }>(
  page: Page,
  query: Query,
  rows: T[],
  valid: (row: T) => boolean
): boolean {
  const { limit, has_more, next_cursor, total } = page

  return (
    orderedRows(rows, valid, query.cursor) &&
    limit === (query.limit ?? 50) &&
    rows.length <= limit &&
    (!query.include_total || (typeof total === 'number' && Number.isSafeInteger(total) && total >= rows.length)) &&
    typeof has_more === 'boolean' &&
    (has_more ? rows.length === limit && next_cursor === rows.at(-1)?.id : next_cursor === null)
  )
}
