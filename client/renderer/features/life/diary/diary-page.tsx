import { useStore } from '@nanostores/react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type React from 'react'

import { $persona } from '@/features/character'
import { useReconnectReload } from '@/shared/hooks/use-reconnect-reload'
import { ArrowLeft, ArrowRight, BookOpen } from '@/shared/lib/icons'
import { cn } from '@/shared/lib/utils'
import { $auth } from '@/shared/store/auth'
import { $locale } from '@/shared/store/locale'
import { type Dictionary, useStrings } from '@/shared/strings'
import { BTN_ICON, ErrorBanner } from '@/ui'
import { ReadingPage } from '@/ui/reading-page'

import { useForegroundRestored, useReadingForeground } from '../use-reading-foreground'

import { DiaryArchiveSearch } from './diary-search'
import { $diaryUi, updateDiaryUi } from './diary-state'
import styles from './diary.module.css'
import { diarySearch } from './search'
import { $diaryByDate, $diaryLoading, $diaryUnreadIds, hydrateDiary } from './store'
import { useDiaryRead } from './use-diary-read'

function localDateKey(d: Date): string {
  const year = String(d.getFullYear()).padStart(4, '0')
  const month = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')

  return `${year}-${month}-${day}`
}

function daysInMonth(first: Date) {
  const date = new Date(first)
  const days = []

  while (date.getMonth() === first.getMonth()) {
    days.push(localDateKey(date))
    date.setDate(date.getDate() + 1)
  }

  return days
}

function formatSelectedDate(key: string, t: Dictionary['living']['diary']) {
  const day = new Date(`${key}T12:00:00`).getDay()

  return t.dateFormat(key, t.weekDayNames[day])
}

export function DiaryPage({ foreground: suppliedForeground }: { foreground: boolean }): React.JSX.Element {
  const ui = useStore($diaryUi)
  const searchResult = useStore(diarySearch.$data)
  const searchLoading = useStore(diarySearch.$loading)
  const searchError = useStore(diarySearch.$error)
  const persona = useStore($persona)
  const diaryByDate = useStore($diaryByDate)
  const loading = useStore($diaryLoading)
  const unreadIds = useStore($diaryUnreadIds)
  const auth = useStore($auth)
  const authKind = auth.kind
  const sessionId = auth.kind === 'authenticated' ? auth.snapshot.sessionId : null
  const dict = useStrings()
  const locale = useStore($locale)
  const calendarHeadingId = useId()
  const t = dict.living.diary
  const tRail = dict.living.rail
  const selectedDate = ui.selectedDate
  const cursor = useMemo(() => new Date(`${ui.month}T12:00:00`), [ui.month])

  const days = useMemo(() => daysInMonth(cursor), [cursor])
  const firstDayOffset = (cursor.getDay() + 6) % 7
  const article = useRef<HTMLElement>(null)
  const today = localDateKey(new Date())

  function moveMonth(delta: number) {
    const date = new Date(cursor)
    date.setMonth(date.getMonth() + delta)
    const month = localDateKey(date)
    updateDiaryUi({ month, selectedDate: month, scrollTop: 0 })
  }

  const [loadFailed, setLoadFailed] = useState(false)
  const { reloadKey, reload } = useReconnectReload()

  const foreground = useReadingForeground(suppliedForeground)

  useForegroundRestored(foreground, () => {
    if (loadFailed) {
      reload()
    }
  })

  const displayName = persona?.name || tRail.companionFallback
  const isToday = selectedDate === today

  useEffect(() => {
    if (authKind !== 'authenticated') {
      return
    }

    let cancelled = false
    setLoadFailed(false)

    void hydrateDiary({ from: days[0], to: days[days.length - 1] }).then(loaded => {
      if (!cancelled) {
        setLoadFailed(!loaded)
      }
    })

    return () => {
      cancelled = true
    }
  }, [days, authKind, sessionId, reloadKey])

  const entry = diaryByDate[selectedDate]
  const unread = entry && unreadIds.has(entry.id)
  const receipt = useDiaryRead(sessionId, !ui.search.applied && !loading && unread ? entry.id : undefined, foreground)

  return (
    <ReadingPage
      hint={t.intro}
      onScroll={scrollTop => updateDiaryUi({ scrollTop })}
      restoreReady={ui.search.applied ? !searchLoading && (searchResult !== null || searchError) : !loading}
      scrollTop={ui.scrollTop}
      title={tRail.diary}
    >
      <DiaryArchiveSearch
        foreground={foreground}
        onOpen={date =>
          updateDiaryUi({
            selectedDate: date,
            month: `${date.slice(0, 7)}-01`,
            search: { ...ui.search, applied: null },
            scrollTop: 0
          })
        }
      />
      {!ui.search.applied && (
        <div className={styles.shell}>
          <aside aria-labelledby={calendarHeadingId} className={cn('liquid-glass-card', styles.calendar)}>
            <div className={styles.calendarHeader}>
              <button
                aria-label={t.previousMonth}
                className={BTN_ICON}
                disabled={ui.month === '0001-01-01'}
                onClick={() => moveMonth(-1)}
                type="button"
              >
                <ArrowLeft aria-hidden="true" size={16} />
              </button>
              <h3 className={styles.monthLabel} id={calendarHeadingId}>
                {new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long' }).format(cursor)}
              </h3>
              <button
                aria-label={t.nextMonth}
                className={BTN_ICON}
                disabled={ui.month === '9999-12-01'}
                onClick={() => moveMonth(1)}
                type="button"
              >
                <ArrowRight aria-hidden="true" size={16} />
              </button>
            </div>

            <div className={styles.weekHeader}>
              {t.weekHeader.map((d, index) => (
                <span className={styles.weekDay} key={t.weekDayNames[(index + 1) % 7]}>
                  {d}
                </span>
              ))}
            </div>

            <div className={styles.grid}>
              {days.map((key, index) => {
                const dayEntry = diaryByDate[key]
                const unread = dayEntry !== undefined && unreadIds.has(dayEntry.id)
                const dateLabel = formatSelectedDate(key, t)
                const selected = key === selectedDate

                return (
                  <button
                    aria-current={key === today ? 'date' : undefined}
                    aria-label={unread ? `${dateLabel} · ${t.unread}` : dateLabel}
                    aria-pressed={selected}
                    className={cn(
                      styles.dayCell,
                      selected && styles.dayCellSelected,
                      dayEntry && styles.dayCellHasEntry
                    )}
                    key={key}
                    onClick={() => {
                      if (!selected) {
                        updateDiaryUi({ selectedDate: key, scrollTop: 0 })
                      } else if (receipt.failed) {
                        receipt.retry()
                      }

                      if (dayEntry) {
                        requestAnimationFrame(() => article.current?.scrollIntoView({ block: 'nearest' }))
                      }
                    }}
                    style={index === 0 && firstDayOffset > 0 ? { gridColumnStart: firstDayOffset + 1 } : undefined}
                    type="button"
                  >
                    {index + 1}
                    {unread && <span aria-hidden="true" className={styles.dotUnread} />}
                  </button>
                )
              })}
            </div>
          </aside>

          <article className={cn('liquid-glass-card', styles.entry)} ref={article}>
            <header className={styles.entryHeader}>
              <h3 className={styles.entryDate}>{formatSelectedDate(selectedDate, t)}</h3>
              {isToday && <span className={styles.todayBadge}>{t.todayBadge}</span>}
            </header>

            {loadFailed && !loading && (
              <ErrorBanner message={t.loadFailed} onRetry={reload} retryLabel={dict.common.retry} tone="danger" />
            )}
            {receipt.failed && (
              <ErrorBanner message={t.readFailed} onRetry={receipt.retry} retryLabel={dict.common.retry} />
            )}
            {loading ? (
              <p className={styles.loading}>{t.loading}</p>
            ) : entry ? (
              <div className={styles.contentArea}>
                {entry.title ? <h4 className={styles.entryTitle}>{entry.title}</h4> : null}
                <p className={styles.bodyText} ref={receipt.body}>
                  {entry.body}
                </p>
                <div className={styles.signature}>{t.signature(displayName)}</div>
              </div>
            ) : loadFailed ? null : (
              <div className={styles.emptyContainer}>
                <BookOpen className={styles.emptyIcon} size={36} />
                <p className={styles.emptyTitle}>{t.emptyTitle}</p>
                <p className={styles.emptyHint}>{isToday ? t.emptyHintToday : t.emptyHintOther}</p>
              </div>
            )}
          </article>
        </div>
      )}
    </ReadingPage>
  )
}
