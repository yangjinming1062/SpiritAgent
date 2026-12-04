import type React from 'react'
import { useId } from 'react'

import { presetDisplayName } from '@/features/conversation'
import { SlidersHorizontal } from '@/shared/lib/icons'
import { cn } from '@/shared/lib/utils'
import { useStrings } from '@/shared/strings'
import { BTN_COMPACT, CapsuleTabs, FIELD_LABEL, INPUT_CLASS, SearchField } from '@/ui'
import type { CompanionMemoryBrowser } from '@client-shared/ipc/ui-state'
import type { MemoryCounts, SystemPresetSummary } from '@protocol'

export type MemorySectionId = 'recall' | 'profile'
export type MemoryStatusFilter = CompanionMemoryBrowser['status']

export function MemoryToolbar({
  onChangeSection,
  section
}: {
  onChangeSection: (id: MemorySectionId) => void
  section: MemorySectionId
}): React.JSX.Element {
  const { memory, persona } = useStrings().settings

  return (
    <div className="shrink-0">
      <CapsuleTabs
        ariaLabel={persona.memoryScopeAria}
        onChange={onChangeSection}
        options={[
          { label: persona.memoryKindRecall, value: 'recall' },
          { label: memory.profile.title, value: 'profile' }
        ]}
        size="sm"
        value={section}
      />
    </div>
  )
}

export function MemoryRecallFilters({
  counts,
  filterSource,
  onChangePreset,
  onChangeQuery,
  onChangeStatus,
  onToggle,
  open,
  presetId,
  presets,
  query,
  status
}: {
  counts: MemoryCounts | null
  filterSource: React.Ref<HTMLSelectElement>
  onChangePreset: (id: string) => void
  onChangeQuery: (query: string) => void
  onChangeStatus: (status: MemoryStatusFilter) => void
  onToggle: () => void
  open: boolean
  presetId: string
  presets: readonly SystemPresetSummary[]
  query: string
  status: MemoryStatusFilter
}): React.JSX.Element {
  const dict = useStrings()
  const { memory: t, persona } = dict.settings
  const filterId = useId()
  const companionLabel = dict.living.rail.companionFallback
  const assistants = presets.filter(preset => preset.id !== 'companion')
  const preset = assistants.find(item => item.id === presetId)
  const sourceLabel = preset ? presetDisplayName(dict, preset) : presetId
  const showSource = assistants.length > 0 || presetId !== 'companion'

  const filters = [
    presetId !== 'companion' ? sourceLabel : null,
    status !== 'active' ? t.statusLabels[status] : null
  ].filter(Boolean)

  const options: ReadonlyArray<{ label: string; value: MemoryStatusFilter }> = [
    { label: counts ? t.tabActive(counts.active) : t.statusLabels.active, value: 'active' },
    { label: counts ? t.tabCandidate(counts.candidate) : t.statusLabels.candidate, value: 'candidate' },
    { label: counts ? t.tabInvalidated(counts.invalidated) : t.statusLabels.invalidated, value: 'invalidated' },
    { label: counts ? t.tabExpired(counts.expired) : t.statusLabels.expired, value: 'expired' }
  ]

  return (
    <div className="shrink-0 space-y-2">
      <div className="flex items-center gap-2">
        <SearchField
          ariaLabel={persona.memorySearchAria}
          className="min-w-0 max-w-none flex-1"
          onChange={onChangeQuery}
          placeholder={persona.memorySearchPlaceholder}
          type="search"
          value={query}
        />
        <button
          aria-controls={filterId}
          aria-expanded={open}
          className={cn(BTN_COMPACT, 'min-h-8 shrink-0', filters.length > 0 && 'border-accent-line text-accent')}
          onClick={onToggle}
          type="button"
        >
          <SlidersHorizontal aria-hidden="true" size={15} />
          {t.filters}
        </button>
      </div>
      <div
        className="flex flex-wrap gap-3 rounded-xl border border-line-hairline bg-surface-card px-3 py-2.5"
        hidden={!open}
        id={filterId}
      >
        {showSource ? (
          <label className="min-w-32 flex-1">
            <span className={FIELD_LABEL}>{t.filterSourceLabel}</span>
            <select
              className={INPUT_CLASS}
              onChange={event => onChangePreset(event.currentTarget.value)}
              ref={filterSource}
              value={presetId}
            >
              <option value="companion">{companionLabel}</option>
              {assistants.map(item => (
                <option key={item.id} value={item.id}>
                  {presetDisplayName(dict, item)}
                </option>
              ))}
              {presetId !== 'companion' && !preset ? <option value={presetId}>{sourceLabel}</option> : null}
            </select>
          </label>
        ) : null}
        <label className="min-w-32 flex-1">
          <span className={FIELD_LABEL}>{t.filterStatusLabel}</span>
          <select
            className={INPUT_CLASS}
            onChange={event => {
              const option = options.find(item => item.value === event.currentTarget.value)

              if (option) {
                onChangeStatus(option.value)
              }
            }}
            value={status}
          >
            {options.map(option => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {!open && filters.length > 0 ? <p className="break-words text-xs text-muted">{filters.join(' · ')}</p> : null}
    </div>
  )
}
