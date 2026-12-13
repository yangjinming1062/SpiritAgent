import { useStore } from '@nanostores/react'
import type React from 'react'
import { type Ref, useId, useState } from 'react'

import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { ChevronDown } from '@/shared/lib/icons'
import { cn } from '@/shared/lib/utils'
import { $locale } from '@/shared/store/locale'
import { notifyError } from '@/shared/store/notifications'
import { useStrings } from '@/shared/strings'
import {
  Badge,
  BTN_GHOST,
  BTN_SUBTLE,
  CHIP,
  Disclosure,
  ErrorBanner,
  HINT_TEXT,
  INPUT_CLASS,
  OverflowMenu,
  OverflowMenuAction
} from '@/ui'
import type { CompanionMemoryDraft } from '@client-shared/ipc/ui-state'
import type { MemoryDetail, MemoryItem } from '@protocol'

import { memoryDetail } from './memory-requests'

/** 记忆的计数分桶：与服务端 memory_counts 一致；判定不了时返回 null，调用方回源确认。 */
export function memoryCountBucket(item: { expires_at: null | string; status: string }): null | string {
  const expired = item.expires_at !== null && new Date(item.expires_at).getTime() <= Date.now()

  if (item.status === 'active') {
    return expired ? 'expired' : 'active'
  }

  if (item.status === 'candidate') {
    return expired ? 'expired' : 'candidate'
  }

  if (item.status === 'invalidated') {
    return 'invalidated'
  }

  return null
}

export function MemoryItemCard({
  busy,
  cardRef,
  draft,
  editing,
  expanded,
  filterStatus = 'active',
  onChange,
  onClose,
  onEdit,
  onForget,
  onKeepMine,
  onReset,
  onSave,
  onToggle = onEdit,
  row
}: {
  busy: boolean
  cardRef?: Ref<HTMLElement>
  draft?: CompanionMemoryDraft
  editing: boolean
  expanded?: boolean
  filterStatus?: string
  onChange: (value: string) => void
  onClose: () => void
  onEdit: () => void
  onForget: () => void
  onKeepMine: () => void
  onReset: () => void
  onSave: () => void
  onToggle?: () => void
  row: MemoryItem
}): React.ReactElement {
  const dict = useStrings()
  const persona = dict.settings.persona
  const t = dict.settings.memory
  const locale = useStore($locale)
  const detailsId = useId()
  const conflict = Boolean(draft && row.content_version !== draft.baseVersion)
  const profile = row.kind === 'user_profile'
  const extraLabel = row.context || persona.profileAdditionalDetail
  const bucket = memoryCountBucket(row)
  const staleLabel = bucket && bucket !== filterStatus ? t.statusLabels[bucket as keyof typeof t.statusLabels] : null
  const date = row.updated_at ? new Date(row.updated_at).toLocaleDateString(locale) : null
  const metadata = [row.context, date].filter(Boolean).join(' · ')

  const menu = (
    <OverflowMenu label={dict.common.moreActions}>
      {!editing ? <OverflowMenuAction label={persona.memoryEdit} onClick={onEdit} /> : null}
      <OverflowMenuAction
        danger
        disabled={busy}
        label={profile ? persona.profileForgetOneAction : persona.memoryForgetAction}
        onClick={onForget}
      />
    </OverflowMenu>
  )

  if (!editing && profile) {
    return (
      <article className="liquid-glass-card flex items-start gap-1 rounded-xl py-1 pl-3 pr-1.5">
        <button
          aria-expanded={false}
          className="min-w-0 flex-1 rounded-lg py-1.5 text-left"
          onClick={onEdit}
          type="button"
        >
          <span className="block text-[11px] text-muted">{extraLabel}</span>
          <span className="mt-0.5 line-clamp-2 whitespace-pre-wrap break-words text-[13px] leading-6 text-body">
            {row.content}
          </span>
          {draft && <span className="text-[11px] text-accent">{dict.common.unsavedChanges}</span>}
        </button>
        {menu}
      </article>
    )
  }

  if (!editing) {
    return (
      <article>
        <div className="flex items-start gap-1 px-2 py-1.5">
          <button
            aria-controls={detailsId}
            aria-expanded={expanded}
            className="flex min-h-10 min-w-0 flex-1 items-start gap-2 rounded-lg px-2 py-2 text-left hover:bg-fill-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
            data-memory-id={row.id}
            onClick={onToggle}
            type="button"
          >
            <span className="min-w-0 flex-1">
              <span
                className={cn(
                  'block whitespace-pre-wrap break-words text-[13px] leading-5 text-strong',
                  !expanded && 'line-clamp-2'
                )}
              >
                {row.content}
              </span>
              {metadata || staleLabel || draft ? (
                <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] leading-4 text-muted">
                  {metadata ? <span className="break-words">{metadata}</span> : null}
                  {staleLabel ? <Badge>{staleLabel}</Badge> : null}
                  {draft ? <span className="text-accent">{dict.common.unsavedChanges}</span> : null}
                </span>
              ) : null}
            </span>
            <ChevronDown
              aria-hidden="true"
              className={cn('mt-0.5 shrink-0 text-muted', expanded && 'rotate-180')}
              size={15}
            />
          </button>
          {menu}
        </div>
        <div id={detailsId}>
          {expanded ? (
            <div className="space-y-2 px-4 pb-3">
              <MemoryDetails key={row.content_version} row={row} />
              <button className={BTN_SUBTLE} onClick={onEdit} type="button">
                {persona.memoryEdit}
              </button>
            </div>
          ) : null}
        </div>
      </article>
    )
  }

  return (
    <article
      className={cn(
        'outline-1 -outline-offset-1 outline-accent',
        profile ? 'liquid-glass-card rounded-xl' : 'bg-fill-faint'
      )}
      ref={cardRef}
    >
      <div className="space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="text-[13px] font-medium text-strong" htmlFor={`memory-${row.id}`}>
            {profile ? extraLabel : persona.memoryEdit}
          </label>
          <div className="flex items-center gap-2">
            {draft ? <span className={HINT_TEXT}>{dict.common.unsavedChanges}</span> : null}
            <button className={BTN_GHOST} onClick={onClose} type="button">
              {persona.memoryCollapse}
            </button>
            {!profile && menu}
          </div>
        </div>
        <textarea
          className={cn(INPUT_CLASS, 'min-h-24 resize-y')}
          disabled={busy}
          id={`memory-${row.id}`}
          onChange={event => onChange(event.target.value)}
          rows={profile ? 3 : 4}
          value={draft?.content ?? row.content}
        />
        {filterStatus !== 'active' ? <p className={HINT_TEXT}>{persona.memorySaveHint}</p> : null}
        {conflict ? (
          <div className="space-y-2 rounded-xl border border-line-hairline p-3">
            <p className="text-[11px] text-warning">
              {profile ? persona.profileLatestContent : persona.memoryLatestContent}
            </p>
            <p className="whitespace-pre-wrap break-words text-[13px] text-body">{row.content}</p>
            <button className={BTN_SUBTLE} disabled={busy} onClick={onKeepMine} type="button">
              {dict.common.keepMyEdits}
            </button>
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <button
            className={BTN_SUBTLE}
            disabled={busy || !draft?.content.trim() || conflict}
            onClick={onSave}
            type="button"
          >
            {busy ? dict.common.saving : filterStatus === 'active' ? dict.common.saveChanges : persona.memorySaveAgain}
          </button>
          <button className={BTN_GHOST} disabled={busy || !draft} onClick={onReset} type="button">
            {dict.common.cancel}
          </button>
        </div>
        {profile ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line-hairline pt-2">
            <p className={cn(HINT_TEXT, 'min-w-0 break-words')}>
              {t.updated} {date}
            </p>
            <button className={cn(BTN_GHOST, 'text-danger-fg')} disabled={busy} onClick={onForget} type="button">
              {persona.profileForgetOneAction}
            </button>
          </div>
        ) : (
          <MemoryDetails key={row.content_version} row={row} />
        )}
      </div>
    </article>
  )
}

function MemoryDetails({ row }: { row: MemoryItem }): React.ReactElement {
  const dict = useStrings()
  const t = dict.settings.memory
  const [detail, setDetail] = useState<MemoryDetail | null>(null)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const begin = useAsyncGuard()

  const load = async (): Promise<void> => {
    if (detail || loading) {
      return
    }

    const isLive = begin()
    setLoading(true)
    setFailed(false)

    try {
      const result = await memoryDetail(row)

      if (isLive()) {
        setDetail(result)
      }
    } catch (error) {
      if (isLive()) {
        setFailed(true)
        notifyError(error, t.loadFailedToast)
      }
    } finally {
      if (isLive()) {
        setLoading(false)
      }
    }
  }

  return (
    <Disclosure
      bodyClassName="space-y-2"
      chevron
      className="text-[11px] leading-relaxed text-muted"
      onOpenChange={open => {
        if (open) {
          void load()
        }
      }}
      title={t.evidence}
      variant="inline"
    >
      <p>
        {t.basis[row.basis]} · {t.usage[row.usage]}
      </p>
      {row.reason ? <p className="whitespace-pre-wrap break-words">{row.reason}</p> : null}
      {row.expires_at ? (
        <p>
          {t.expires} {row.expires_at}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-1">
        {row.tags.map(tag => (
          <span className={CHIP} key={tag}>
            {tag}
          </span>
        ))}
      </div>
      {loading ? <p>{t.loading}</p> : null}
      {failed ? (
        <ErrorBanner message={t.loadFailedHint} onRetry={() => void load()} retryLabel={dict.common.retry} />
      ) : null}
      {detail?.evidence.map((entry, index) => (
        <blockquote className="border-l border-line-hairline pl-2" key={`${entry.fingerprint}-${index}`}>
          {entry.stance ? t.stance[entry.stance] : ''} · {entry.created_at}
          <br />
          {entry.quote}
        </blockquote>
      ))}
    </Disclosure>
  )
}
