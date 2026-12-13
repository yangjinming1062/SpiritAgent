import { Plus } from '@/shared/lib/icons'
import { cn } from '@/shared/lib/utils'
import { useStrings } from '@/shared/strings'

import { SearchField } from './components'
import { BTN_PRIMARY, BTN_SUBTLE } from './palette'

export function LibraryToolbar({
  query,
  searchLabel,
  createLabel,
  createDisabled = false,
  onQueryChange,
  onSearch,
  onCreate
}: {
  query: string
  searchLabel: string
  createLabel: string
  createDisabled?: boolean
  onQueryChange: (query: string) => void
  onSearch?: () => void
  onCreate: () => void
}): React.JSX.Element {
  const t = useStrings()

  return (
    <form
      className="flex min-w-0 flex-wrap items-center gap-2"
      onSubmit={event => {
        event.preventDefault()

        onSearch?.()
      }}
    >
      <SearchField
        ariaLabel={searchLabel}
        className="min-w-32 max-w-none flex-1"
        onChange={onQueryChange}
        placeholder={searchLabel}
        type="search"
        value={query}
      />
      {onSearch ? (
        <button className={cn(BTN_SUBTLE, 'shrink-0 whitespace-nowrap px-3')} type="submit">
          {t.ui.search.submit}
        </button>
      ) : null}
      <button
        className={cn(BTN_PRIMARY, 'shrink-0 whitespace-nowrap')}
        disabled={createDisabled}
        onClick={onCreate}
        type="button"
      >
        <Plus className="size-3.5" />
        <span>{createLabel}</span>
      </button>
    </form>
  )
}
