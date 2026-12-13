import { createQueryResource } from '@/shared/lib/query-resource'
import { requestResource } from '@/shared/lib/resource-request'

import type { ApiSchemas } from '../../../../../shared/api.generated'
import { type ArchiveSearchFilters, archiveSearchQuery } from '../../../../../shared/archive-search'

import { validDiaryEntries } from './store'

export const diarySearch = createQueryResource<ApiSchemas['DiarySearchResponse'] | null>(null, 'diary-search')

export function searchDiary(filters: ArchiveSearchFilters): Promise<void> {
  const query = archiveSearchQuery(filters)

  return diarySearch.load(JSON.stringify(query), async () => {
    const result = await requestResource('companion_journal.search_diary_entries', { query })
    const status = result?.search

    if (
      !validDiaryEntries(result?.entries, query.date_from, query.date_to) ||
      typeof status?.indexing !== 'boolean' ||
      !['hybrid', 'keyword', 'timeline'].includes(status.mode)
    ) {
      throw new Error('Invalid diary search results')
    }

    return result
  })
}
