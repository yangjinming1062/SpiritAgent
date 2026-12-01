/** 每次读取单独记录经过的服务端游标，避免恢复阅读位置时重复请求同一页。 */
export function pageCursorTracker(initial: string | null) {
  const seen = new Set(initial === null ? [] : [initial])
  return (next: string | null, count: number): void => {
    if (next !== null) {
      if (count === 0 || seen.has(next)) {
        throw new Error('分页结果未能继续，请刷新后重试')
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
