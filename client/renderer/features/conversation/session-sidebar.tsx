import { useStore } from '@nanostores/react'
import type React from 'react'
import { memo, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'

import { captureAuthScope } from '@/shared/lib/authed-api'
import {
  Archive,
  ArchiveOff,
  ArrowRight,
  CalendarPlus,
  Check,
  Clock,
  type IconComponent,
  Messages,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Trash2
} from '@/shared/lib/icons'
import { cn } from '@/shared/lib/utils'
import { $auth } from '@/shared/store/auth'
import { useStrings } from '@/shared/strings'
import { Badge, confirmAction, ErrorBanner, IconAction, INPUT_CLASS, Pager, SearchField, Spinner } from '@/ui'
import type { SessionInfo } from '@protocol'

import { $chatSessionId } from './chat-store'
import { $busySessions } from './chat-store'
import { CompanionAvatar } from './companion-avatar'
import { isContextMenuKey, MessageContextMenu } from './message-context-menu'
import { $pendingSessionIds, markAllConversationsRead } from './pending-messages'
import { sessionDisplayTitle } from './preset-labels'
import { presetIcon, PresetPickerModal } from './preset-picker-modal'
import { archiveSession, createNewSession, deleteSession, pinSession, renameSession } from './sessions/actions'
import { fetchArchived, fetchSessions, runSessionSearch, setSessionSort } from './sessions/list'
import { fetchSystemPresets } from './sessions/presets'
import { switchSession } from './sessions/selection'
import {
  $archiveOpen,
  $sessionSearch,
  $sessionSort,
  $systemPresets,
  $systemPresetsFetched,
  $systemPresetsLoading,
  isCompanionSession,
  sessionLists,
  type SessionSort,
  TITLE_MAX_CHARS
} from './sessions/state'

// 列表里的内联重命名输入框保留原生右键与快捷键行为，不打开会话列表菜单。
function isEditableTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.closest('input, textarea, [contenteditable="true"]') !== null
}

function buildSortOptions(
  t: ReturnType<typeof useStrings>['conversation']['sessionSidebar']
): { icon: IconComponent; label: string; value: SessionSort }[] {
  return [
    { icon: Clock, label: t.sortOptions.recent, value: 'recent' },
    { icon: CalendarPlus, label: t.sortOptions.created, value: 'created' },
    { icon: Messages, label: t.sortOptions.messages, value: 'messages' }
  ]
}

function formatSessionTime(
  timestamp: number | undefined,
  tStrings: ReturnType<typeof useStrings>['conversation']['sessionSidebar']['time']
): string {
  if (!timestamp) {
    return tStrings.now
  }

  const date = new Date(timestamp)
  const now = new Date()
  const isToday = date.toDateString() === now.toDateString()
  const timeStr = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

  if (isToday) {
    return tStrings.todayPrefix(timeStr)
  }

  const yesterday = new Date(now)
  yesterday.setDate(yesterday.getDate() - 1)

  if (date.toDateString() === yesterday.toDateString()) {
    return tStrings.yesterdayPrefix(timeStr)
  }

  return tStrings.dateFormat(date.getMonth() + 1, date.getDate(), timeStr)
}

export function SessionSidebar({
  companionSessionId,
  companionUnread = false,
  headerAction,
  onSessionSelected
}: {
  companionSessionId: string | null
  companionUnread?: boolean
  headerAction?: React.ReactNode
  onSessionSelected?: () => void
}): React.JSX.Element {
  const auth = useStore($auth)
  const authSessionId = auth.kind === 'authenticated' ? auth.snapshot.sessionId : null
  const search = useStore($sessionSearch)
  const searchActive = Boolean(search.trim())
  const sort = useStore($sessionSort)
  const list = searchActive ? sessionLists.search : sessionLists.sessions
  const status = useStore(list.status)
  const results = useStore(list.rows)
  const waiting = searchActive && status.query !== search.trim()
  const sessions = waiting ? [] : results
  const loading = waiting || status.loading
  const sessionsError = waiting ? null : status.error
  const archivedSessions = useStore(sessionLists.archived.rows)
  const archive = useStore(sessionLists.archived.status)
  const loadPage = (append: boolean) => (searchActive ? runSessionSearch(search, append) : fetchSessions(append))
  const archiveOpen = useStore($archiveOpen)
  const activeSessionId = useStore($chatSessionId)
  const presets = useStore($systemPresets)
  const presetsLoading = useStore($systemPresetsLoading)
  const presetsFetched = useStore($systemPresetsFetched)
  const dict = useStrings()
  const t = dict.conversation.sessionSidebar
  const tActions = t.actions
  const sortOptions = buildSortOptions(t)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [listMenuPosition, setListMenuPosition] = useState<{ x: number; y: number } | null>(null)
  const listMenuOrigin = useRef<HTMLElement | null>(null)
  const listMenuId = useId()
  const conversationStrings = dict.chat.nav

  const sessionRow = (session: SessionInfo, searchResult = false) => (
    <SessionRow
      isActive={session.id === activeSessionId}
      key={session.id}
      onSessionSelected={onSessionSelected}
      searchResult={searchResult}
      session={session}
      unread={companionUnread && session.id === companionSessionId}
    />
  )

  useEffect(() => {
    if (!authSessionId) {
      return
    }

    const q = search.trim()

    if (!q) {
      void runSessionSearch('')

      return
    }

    const timer = setTimeout(() => void runSessionSearch(q), 300)

    return () => clearTimeout(timer)
  }, [authSessionId, search])

  useEffect(() => {
    if (!authSessionId) {
      return
    }

    void fetchSessions()
    void fetchArchived()
  }, [authSessionId])

  useEffect(() => {
    if (authSessionId && !presetsFetched) {
      void fetchSystemPresets()
    }
  }, [authSessionId, presetsFetched])

  const handleCreate = (): void => {
    setPickerOpen(true)
  }

  const handlePickerConfirm = async (presetId: string): Promise<void> => {
    setPickerOpen(false)

    if (await createNewSession(presetId)) {
      onSessionSelected?.()
    }
  }

  const chatRowOf = (target: EventTarget | null): HTMLElement | null => {
    const row = target instanceof Element ? target.closest('[data-chat-row]') : null

    return row instanceof HTMLElement ? row : null
  }

  const openListMenu = (event: React.MouseEvent<HTMLDivElement>): void => {
    if (isEditableTarget(event.target)) {
      return
    }

    event.preventDefault()
    listMenuOrigin.current = chatRowOf(event.target)
    setListMenuPosition({ x: event.clientX, y: event.clientY })
  }

  // 菜单关掉再还焦点：菜单卸载会把焦点丢给 body，键盘打开后需要回到原行。
  const closeListMenu = (restoreFocus = false): void => {
    setListMenuPosition(null)

    if (restoreFocus) {
      listMenuOrigin.current?.focus({ preventScroll: true })
    }
  }

  const openListMenuFromKeyboard = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (!isContextMenuKey(event) || isEditableTarget(event.target)) {
      return
    }

    const row = chatRowOf(event.target)

    if (!row) {
      return
    }

    event.preventDefault()
    listMenuOrigin.current = row

    const bounds = row.getBoundingClientRect()

    setListMenuPosition({ x: bounds.left + 8, y: bounds.bottom })
  }

  const systemSessions = sessions.filter(s => s.kind === 'special')
  const ordinarySessions = sessions.filter(s => s.kind !== 'special')
  const pinnedOrdinarySessions = ordinarySessions.filter(s => s.pinned)
  const unpinnedOrdinarySessions = ordinarySessions.filter(s => !s.pinned)

  return (
    <aside className="flex h-full w-full min-h-0 flex-col overflow-hidden text-xs">
      <div className="flex items-center justify-between px-3.5 pt-3 pb-1">
        <h3 className="text-sm font-semibold tracking-wide text-strong">{t.title}</h3>
        <div className="flex items-center gap-1">
          {headerAction}
          <button
            aria-label={t.new}
            className="flex size-6 items-center justify-center rounded-lg border border-line-standard bg-fill-faint text-muted transition hover:border-line-strong hover:bg-fill-hover hover:text-strong active:scale-95"
            onClick={handleCreate}
            title={t.new}
            type="button"
          >
            <Plus className="size-3.5" />
          </button>
        </div>
      </div>

      <div className="flex items-center justify-between gap-1.5 px-3 py-1.5">
        <div className="min-w-0 flex-1">
          <SearchField
            ariaLabel={t.searchAria}
            onChange={$sessionSearch.set}
            placeholder={t.searchPlaceholder}
            value={search}
          />
        </div>
        <div className="flex items-center gap-0.5 shrink-0">
          {sortOptions.map(({ icon: Icon, label, value }) => (
            <button
              aria-label={label}
              className={cn(
                'rounded-lg p-1.5 transition-colors',
                value === sort
                  ? 'bg-fill-hover text-strong shadow-xs'
                  : 'text-muted hover:bg-fill-faint hover:text-strong'
              )}
              key={value}
              onClick={() => setSessionSort(value)}
              title={label}
              type="button"
            >
              <Icon className="size-3.5" />
            </button>
          ))}
        </div>
      </div>

      <div
        className="min-h-0 flex-1 space-y-3 overflow-y-auto px-2.5 pb-3 scrollbar-thin"
        onContextMenu={openListMenu}
        onKeyDown={openListMenuFromKeyboard}
      >
        {sessionsError && (
          <ErrorBanner
            detail={sessionsError}
            message={conversationStrings.listFailed}
            onRetry={() => void loadPage(Boolean(status.cursor))}
            retryLabel={dict.common.retry}
            tone="danger"
          />
        )}
        {sessionsError && !sessions.length ? null : searchActive ? (
          <div>
            <div className="mb-1 px-1.5 text-[11px] font-medium text-muted">{t.searchResultsHeading}</div>
            {loading && sessions.length === 0 ? (
              <div className="py-6 text-center text-muted">{t.searching}</div>
            ) : sessions.length === 0 ? (
              <div className="py-6 text-center text-muted">{t.noMatch}</div>
            ) : (
              sessions.map(row => sessionRow(row, true))
            )}
          </div>
        ) : (
          <>
            <div>
              <div className="mb-1.5 flex items-center justify-between px-1.5 text-[11px] font-semibold text-muted tracking-wider">
                <span>{t.systemHeading}</span>
                <Badge>{systemSessions.length}</Badge>
              </div>
              {loading && systemSessions.length === 0 ? (
                <div className="py-3 text-center text-[11px] text-muted">{t.loadingSystem}</div>
              ) : systemSessions.length === 0 ? (
                <div className="rounded-xl border border-dashed border-line-hairline p-3 text-center text-[11px] text-muted">
                  {t.noSystem}
                </div>
              ) : (
                <div className="space-y-0.5">{systemSessions.map(row => sessionRow(row))}</div>
              )}
            </div>

            <div className="pt-1">
              <div className="mb-1.5 flex items-center justify-between px-1.5 text-[11px] font-semibold text-muted tracking-wider">
                <span>{t.ordinaryHeading}</span>
                {ordinarySessions.length > 0 && <Badge>{ordinarySessions.length}</Badge>}
              </div>

              {loading && sessions.length === 0 ? (
                <div className="py-4 text-center text-muted">{t.loadingSessions}</div>
              ) : pinnedOrdinarySessions.length === 0 && unpinnedOrdinarySessions.length === 0 ? (
                <div className="rounded-xl border border-dashed border-line-hairline p-4 text-center text-muted">
                  {t.noOrdinary}
                </div>
              ) : (
                <div className="space-y-0.5">
                  {pinnedOrdinarySessions.length > 0 && (
                    <div className="px-1.5 pt-1 text-[11px] font-semibold text-muted">{conversationStrings.pinned}</div>
                  )}
                  {pinnedOrdinarySessions.map(row => sessionRow(row))}
                  {pinnedOrdinarySessions.length > 0 && unpinnedOrdinarySessions.length > 0 && (
                    <div className="my-1 border-t border-line-hairline opacity-40" />
                  )}
                  {unpinnedOrdinarySessions.length > 0 && (
                    <div className="px-1.5 pt-1 text-[11px] font-semibold text-muted">{conversationStrings.recent}</div>
                  )}
                  {unpinnedOrdinarySessions.map(row => sessionRow(row))}
                </div>
              )}
            </div>
          </>
        )}
        <Pager
          busy={loading}
          className="w-full"
          hasMore={Boolean(!waiting && !sessionsError && status.cursor)}
          mode="more"
          onLoadMore={() => void loadPage(true)}
        />
      </div>

      <div className="border-t border-line-hairline bg-transparent p-2.5">
        <button
          aria-expanded={archiveOpen}
          className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-line-standard bg-fill-faint py-1.5 text-xs text-muted transition hover:border-line-strong hover:bg-fill-hover hover:text-strong active:scale-98"
          onClick={() => $archiveOpen.set(!archiveOpen)}
          type="button"
        >
          <span>{archiveOpen ? t.archive.collapse : t.archive.expand(archivedSessions.length)}</span>
          <ArrowRight className="size-3" />
        </button>
        {archiveOpen && (
          <div
            className="mt-2 max-h-48 space-y-1 overflow-y-auto pr-0.5"
            onContextMenu={openListMenu}
            onKeyDown={openListMenuFromKeyboard}
          >
            {archive.error && (
              <ErrorBanner
                detail={archive.error}
                message={conversationStrings.listFailed}
                onRetry={() => void fetchArchived(Boolean(archive.cursor))}
                retryLabel={dict.common.retry}
              />
            )}
            {archive.error && !archivedSessions.length ? null : archive.loading && archivedSessions.length === 0 ? (
              <div className="py-2 text-center text-muted">{t.archive.loading}</div>
            ) : archivedSessions.length === 0 ? (
              <div className="py-2 text-center text-muted">{t.archive.empty}</div>
            ) : (
              archivedSessions.map(row => sessionRow(row))
            )}
            <Pager
              busy={archive.loading}
              className="w-full"
              hasMore={Boolean(archive.cursor && !archive.error)}
              mode="more"
              onLoadMore={() => void fetchArchived(true)}
            />
          </div>
        )}
      </div>

      {listMenuPosition && (
        <MessageContextMenu
          id={listMenuId}
          items={[
            {
              icon: Check,
              label: tActions.markAllRead,
              onSelect: () => void markAllConversationsRead()
            }
          ]}
          label={t.menuLabel}
          onClose={closeListMenu}
          position={listMenuPosition}
        />
      )}

      {pickerOpen && (
        <PresetPickerModal
          loading={presetsLoading}
          onClose={() => setPickerOpen(false)}
          onConfirm={handlePickerConfirm}
          presets={presets}
        />
      )}
    </aside>
  )
}

const SessionRow = memo(function SessionRow({
  unread: companionUnread,
  session,
  isActive,
  searchResult,
  onSessionSelected
}: {
  unread: boolean
  session: SessionInfo
  isActive: boolean
  searchResult: boolean
  onSessionSelected?: () => void
}): React.JSX.Element {
  const { id, archived, pinned } = session
  const [editing, setEditing] = useState(false)
  const [showActions, setShowActions] = useState(false)
  const running = useSyncExternalStore($busySessions.listen, () => !!$busySessions.get()[session.id])
  const hasPending = useSyncExternalStore($pendingSessionIds.listen, () => $pendingSessionIds.get().has(id))
  const unread = companionUnread || hasPending
  const dict = useStrings()
  const tSidebar = dict.conversation.sessionSidebar
  const actions = tSidebar.actions
  const conversationStrings = dict.chat.nav

  const title = sessionDisplayTitle(dict, session) ?? tSidebar.newSessionFallback

  const timeStr = formatSessionTime(session.last_active || session.started_at, tSidebar.time)
  const msgCount = session.message_count ?? 0
  const RowIcon = presetIcon(session.system_preset_icon_key)

  const select = () => {
    onSessionSelected?.()
    void switchSession(id)
  }

  async function remove() {
    const current = captureAuthScope()

    if (!current) {
      return
    }

    const confirmed = await confirmAction({
      title: tSidebar.confirmDelete(title),
      description: tSidebar.deleteHint,
      variant: 'destructive',
      confirmLabel: actions.delete
    })

    if (confirmed && current()) {
      await deleteSession(id)
    }
  }

  return (
    <div
      aria-current={isActive ? 'true' : undefined}
      aria-label={unread ? `${title} (${dict.living.rail.unread})` : title}
      className={cn(
        'group relative flex cursor-pointer flex-col gap-1 rounded-xl border p-2.5 transition-all duration-150 select-none',
        isActive
          ? 'border-line-standard bg-surface-card text-strong shadow-xs backdrop-blur-md'
          : 'border-transparent bg-transparent text-muted hover:border-line-hairline hover:bg-fill-hover hover:text-strong',
        'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent',
        'min-h-[76px] rounded-lg py-3 pl-14 pr-3'
      )}
      data-chat-row
      onBlur={e => {
        if (!e.currentTarget.contains(e.relatedTarget) && !e.currentTarget.matches(':hover')) {
          setShowActions(false)
        }
      }}
      onClick={() => {
        if (!editing) {
          select()
        }
      }}
      onFocus={() => setShowActions(true)}
      onKeyDown={event => {
        if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault()
          select()
        }
      }}
      onPointerEnter={() => setShowActions(true)}
      onPointerLeave={e => {
        if (!e.currentTarget.matches(':focus-within')) {
          setShowActions(false)
        }
      }}
      role="button"
      tabIndex={0}
      title={title}
    >
      <div className="absolute left-3 top-3">
        {isCompanionSession(session) ? (
          <CompanionAvatar />
        ) : (
          <span className="grid size-8 place-items-center rounded-xl border border-line-hairline bg-accent-soft text-accent">
            <RowIcon size={17} />
          </span>
        )}
      </div>
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {editing ? (
            <SessionTitleInput
              initialTitle={session.title ?? ''}
              onCancel={() => setEditing(false)}
              onCommit={title => {
                setEditing(false)
                void renameSession(session.id, title)
              }}
            />
          ) : (
            <p className={cn('truncate text-[13px] font-medium', isActive ? 'font-semibold text-strong' : 'text-body')}>
              {title}
              {session.pinned && <Pin className="ml-1 inline size-2.5 text-accent opacity-75" />}
            </p>
          )}
        </div>

        <div className="flex items-center gap-0.5 shrink-0" onClick={e => e.stopPropagation()}>
          {running && (
            <Spinner
              ariaLabel={conversationStrings.running}
              className="shrink-0"
              role="status"
              size="sm"
              tone="accent"
            />
          )}
          {showActions && session.kind !== 'special' && !editing && (
            <div className="pointer-events-none absolute bottom-1 right-2 flex items-center gap-0.5 rounded-lg bg-[var(--ui-app-bg)] px-0.5 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
              <IconAction icon={Pencil} label={dict.chat.sessionRename.action} onClick={() => setEditing(true)} />
              {!searchResult && (
                <>
                  {!archived && (
                    <IconAction
                      icon={pinned ? PinOff : Pin}
                      label={pinned ? actions.unpin : actions.pin}
                      onClick={() => void pinSession(id, !pinned)}
                    />
                  )}
                  <IconAction
                    icon={archived ? ArchiveOff : Archive}
                    label={archived ? actions.restore : actions.archive}
                    onClick={() => void archiveSession(id, !archived)}
                  />
                  <IconAction danger icon={Trash2} label={actions.delete} onClick={() => void remove()} />
                </>
              )}
            </div>
          )}
          {searchResult && archived && <Badge tone="count">{tSidebar.badgeArchived}</Badge>}
        </div>
      </div>

      <div className="flex min-w-0 items-center justify-between gap-2 text-[10.5px] text-faint">
        <span className="min-w-0 flex-1 truncate text-xs">
          {isCompanionSession(session)
            ? tSidebar.messageCount(msgCount)
            : (session.preview ?? '').replace(/\s+/g, ' ') || tSidebar.messageCount(msgCount)}
        </span>
        {unread && <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-accent" />}
      </div>
      <span className="mt-0.5 text-[10px] text-faint">{timeStr}</span>
    </div>
  )
})

function SessionTitleInput({
  initialTitle,
  onCommit,
  onCancel
}: {
  initialTitle: string
  onCommit: (title: string) => void
  onCancel: () => void
}): React.JSX.Element {
  const [draft, setDraft] = useState(initialTitle)
  const doneRef = useRef(false)
  const dict = useStrings()

  const finish = (commit: boolean): void => {
    if (doneRef.current) {
      return
    }

    doneRef.current = true

    if (commit) {
      onCommit(draft)
    } else {
      onCancel()
    }
  }

  return (
    <input
      aria-label={dict.chat.sessionRename.inputLabel}
      autoFocus
      className={cn(INPUT_CLASS, 'h-6 px-1.5 py-0 text-xs')}
      maxLength={TITLE_MAX_CHARS}
      onBlur={() => finish(true)}
      onChange={e => setDraft(e.target.value)}
      onClick={e => e.stopPropagation()}
      onFocus={e => e.currentTarget.select()}
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          finish(e.key === 'Enter')
        }
      }}
      placeholder={dict.chat.sessionRename.placeholder}
      title={dict.chat.sessionRename.hint}
      value={draft}
    />
  )
}
