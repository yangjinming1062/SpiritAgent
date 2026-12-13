import { requestResource } from '@/shared/lib/resource-request'
import { getStrings } from '@/shared/strings'
import type { CompanionMemoryDraft } from '@client-shared/ipc/ui-state'
import type { MemoryItem, MemoryListRequest } from '@protocol'

import { isRecord } from '../../../../shared/is-record'
import { isResourceId } from '../../../../shared/resource-id'

function validMemory(row: MemoryItem, preset: string, kind: string): boolean {
  return (
    isResourceId(row?.id) &&
    row.kind === kind &&
    row.system_preset_id === preset &&
    typeof row.content === 'string' &&
    typeof row.context === 'string' &&
    Number.isSafeInteger(row.content_version) &&
    row.content_version > 0 &&
    Array.isArray(row.tags) &&
    row.tags.every(tag => typeof tag === 'string')
  )
}

export function validProfile(rows: MemoryItem[]): boolean {
  if (!Array.isArray(rows)) {
    return false
  }

  const ids = new Set<string>()
  const slots = new Set<string>()

  for (const row of rows) {
    if (!validMemory(row, 'companion', 'user_profile') || row.status !== 'active' || ids.has(row.id)) {
      return false
    }

    ids.add(row.id)

    if (row.slot_key !== null) {
      if (typeof row.slot_key !== 'string' || slots.has(row.slot_key)) {
        return false
      }

      slots.add(row.slot_key)
    }
  }

  return true
}

export async function memoryPage(query: MemoryListRequest & { kind: 'user_profile' | 'recall' }) {
  const page = await requestResource('resource_catalog.get_memories', { query })
  const { memories, counts, next_cursor, has_more } = page

  if (
    page.system_preset_id !== query.system_preset_id ||
    !Array.isArray(memories) ||
    memories.some(row => !validMemory(row, query.system_preset_id, query.kind)) ||
    new Set(memories.map(row => row.id)).size !== memories.length ||
    !isRecord(counts) ||
    !Object.values(counts).every(n => Number.isSafeInteger(n) && n >= 0) ||
    has_more !== (next_cursor !== null) ||
    (has_more &&
      (!memories.length || typeof next_cursor !== 'string' || !next_cursor.trim() || next_cursor === query.cursor))
  ) {
    throw new Error(getStrings().settings.memory.loadFailedHint)
  }

  return page
}

export async function memoryDetail(row: MemoryItem) {
  const result = await requestResource('resource_catalog.get_memory', {
    path: { memory_id: row.id },
    query: { system_preset_id: row.system_preset_id }
  })

  if (
    result?.id !== row.id ||
    !validMemory(result, row.system_preset_id, row.kind) ||
    !Array.isArray(result.evidence)
  ) {
    throw new Error(getStrings().settings.memory.loadFailedHint)
  }

  return result
}

export async function saveMemory(
  row: MemoryItem,
  draft: CompanionMemoryDraft,
  current: () => boolean
): Promise<MemoryItem> {
  const content = draft.content.trim()

  const confirmed = (value: MemoryItem) =>
    value?.id === row.id &&
    validMemory(value, row.system_preset_id, row.kind) &&
    value.content_version > draft.baseVersion &&
    value.content === content &&
    value.status === 'active'

  try {
    const result = await requestResource('resource_catalog.patch_memory', {
      path: { memory_id: row.id },
      body: { content, expected_version: draft.baseVersion, system_preset_id: row.system_preset_id }
    })

    if (!confirmed(result)) {
      throw new Error(getStrings().settings.memory.saveFailedHint)
    }

    return result
  } catch (error) {
    // 写入可能已经提交。读取同一记录确认，避免搜索结果截断或重发写入。
    if (current()) {
      const detail = await memoryDetail(row).catch(() => null)

      if (detail && confirmed(detail)) {
        return detail
      }
    }

    throw error
  }
}
