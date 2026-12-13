import { useStore } from '@nanostores/react'
import { IconPlayerPause, IconPlayerPlay } from '@tabler/icons-react'
import type React from 'react'
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'

import { usePanelActivity } from '@/shared/context/panel-activity'
import { AlertCircle, FileText, RefreshCw, Volume2 } from '@/shared/lib/icons'
import { cn } from '@/shared/lib/utils'
import { useStrings } from '@/shared/strings'
import { Spinner } from '@/ui'
import { clamp } from '@runtime'

import { $chatReadThrough, isVoiceUnread } from './chat-read'
import styles from './chat-voice-bar.module.css'
import { useConversationView } from './conversation-view'
import { isContextMenuKey, MessageContextMenu, type MessageContextMenuItem } from './message-context-menu'
import { $voiceActivity, $voiceBarFailedIds, voiceBarControl } from './voice-link'
import { getVoicePlaybackStore } from './voice-playback'

// 时长来自后端音频，播放状态经 voice-link 投影；本组件不发起文字合成。

interface ChatVoiceBarProps {
  duration?: number
  messageId: string
  playbackKey?: string
  quoteItem?: MessageContextMenuItem
  text: string
  backendMessageId?: string
}

export function ChatVoiceBar({
  duration,
  messageId,
  playbackKey,
  quoteItem,
  text,
  backendMessageId
}: ChatVoiceBarProps): React.JSX.Element {
  const dict = useStrings()
  const t = dict.chat.voice
  const control = voiceBarControl()
  const autoplay = useStore(control.$autoplay)

  const activity = useSyncExternalStore($voiceActivity.listen, () => {
    const { playing, loading, paused } = $voiceActivity.get()

    return playing === messageId
      ? 'playing'
      : loading === messageId
        ? 'loading'
        : paused === messageId
          ? 'paused'
          : null
  })

  const { runtime, eligible } = useConversationView()
  const panelActive = usePanelActivity()
  const playback = getVoicePlaybackStore(runtime.$chatSessionId.get())

  const record = useSyncExternalStore(playback.$revision.listen, () =>
    playbackKey ? playback.recordFor(playbackKey) : undefined
  )

  const readThrough = useStore($chatReadThrough)

  const unavailable = useSyncExternalStore($voiceBarFailedIds.listen, () =>
    Boolean($voiceBarFailedIds.get()[messageId])
  )

  const [expanded, setExpanded] = useState(false)
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const menuId = useId()
  const trimmed = text.trim()

  const closeMenu = useCallback((restoreFocus = false): void => {
    setMenuPosition(null)

    if (restoreFocus) {
      buttonRef.current?.focus({ preventScroll: true })
    }
  }, [])

  useEffect(() => {
    closeMenu()
  }, [eligible, panelActive, runtime, messageId, closeMenu])

  const isPlaying = activity === 'playing'
  const isLoading = activity === 'loading'
  const position = record?.positionSeconds ?? 0
  const listened = record?.listened === true
  const unread = isVoiceUnread(record, backendMessageId, readThrough)
  const isPaused = !isPlaying && !isLoading && (activity === 'paused' || position > 0)

  const hasRealDuration = typeof duration === 'number' && duration > 0
  const effectiveSec = hasRealDuration ? duration : 1
  const sec = clamp(effectiveSec, 1, 60)
  const widthPx = 88 + Math.round(((sec - 1) / 59) * (220 - 88))

  const state = isLoading
    ? 'loading'
    : isPlaying
      ? 'playing'
      : unavailable
        ? 'failed'
        : isPaused
          ? 'paused'
          : listened
            ? 'listened'
            : 'unheard'

  const action = isPlaying || isLoading ? t.pause : unavailable ? t.retryPlayback : isPaused ? t.resume : t.play
  const label = [t[state], hasRealDuration ? `${Math.ceil(duration)}″` : '', action].filter(Boolean).join(', ')
  const progress = hasRealDuration ? Math.min(100, (position / duration) * 100) : 0

  const handleClick = (e: React.MouseEvent): void => {
    e.stopPropagation()
    closeMenu()
    control.toggle(messageId)
  }

  return (
    <div className="flex min-w-0 max-w-full flex-col items-start">
      <span
        className="relative inline-flex max-w-full pr-3 align-top"
        onContextMenu={event => {
          event.preventDefault()
          event.stopPropagation()

          if (eligible && panelActive) {
            setMenuPosition({ x: event.clientX, y: event.clientY })
          }
        }}
      >
        <button
          aria-controls={menuPosition ? menuId : undefined}
          aria-expanded={menuPosition !== null}
          aria-haspopup="menu"
          aria-label={label}
          aria-pressed={isPlaying}
          className={cn(
            'group/voicebar relative inline-flex h-9 max-w-full items-center justify-between overflow-hidden rounded-lg px-3.5 text-xs backdrop-blur-md transition select-none cursor-pointer',
            'border border-line-standard bg-surface-card text-strong shadow-xs hover:border-line-strong hover:bg-surface-card/90',
            isPlaying && 'bg-accent-soft/40 border-accent-line/50',
            unavailable && !isLoading && 'text-danger-fg'
          )}
          data-voice-state={state}
          onClick={handleClick}
          onKeyDown={event => {
            if (isContextMenuKey(event)) {
              event.preventDefault()
              event.stopPropagation()

              if (eligible && panelActive) {
                const bounds = event.currentTarget.getBoundingClientRect()
                setMenuPosition({ x: bounds.left, y: bounds.bottom })
              }
            }
          }}
          ref={buttonRef}
          style={{ width: `${widthPx}px` }}
          title={label}
          type="button"
        >
          <div className="flex items-center gap-1.5">
            {isLoading ? (
              <Spinner className="shrink-0" size="sm" tone="accent" />
            ) : isPlaying ? (
              <Volume2 className={cn('size-4 shrink-0 text-accent', styles.playing)} />
            ) : unavailable ? (
              <AlertCircle className="size-4 shrink-0 text-danger-fg" />
            ) : (
              <Volume2 className="size-3.5 shrink-0 text-muted group-hover/voicebar:text-strong transition-colors" />
            )}
          </div>
          <span
            className={cn(
              'ml-2 text-[11px] font-medium tabular-nums',
              isPlaying ? 'text-accent font-semibold' : 'text-muted'
            )}
          >
            {unavailable && !isLoading ? t.retryShort : hasRealDuration ? `${Math.ceil(duration)}″` : '…'}
          </span>
          {(position > 0 || isPlaying) && hasRealDuration ? (
            <span
              aria-label={t.progress}
              aria-valuemax={100}
              aria-valuemin={0}
              aria-valuenow={Math.round(progress)}
              className="absolute inset-x-3 bottom-1 h-0.5 overflow-hidden rounded-full bg-fill-hover"
              role="progressbar"
            >
              <span className="block h-full rounded-full bg-accent" style={{ width: `${progress}%` }} />
            </span>
          ) : null}
        </button>
        {unread ? (
          <span aria-hidden="true" className="absolute right-0 top-1 size-1.5 rounded-full bg-red-500" />
        ) : null}
      </span>
      {expanded && trimmed ? (
        <div
          className="mt-1 max-h-60 max-w-full overflow-y-auto rounded-lg border border-line-standard bg-surface-card p-2.5 text-xs leading-relaxed text-strong shadow-inner backdrop-blur-md select-text cursor-text whitespace-pre-wrap break-words font-sans"
          data-transcript
        >
          {trimmed}
        </div>
      ) : null}
      {menuPosition && eligible && panelActive ? (
        <MessageContextMenu
          id={menuId}
          items={[
            {
              disabled: !trimmed,
              icon: FileText,
              label: expanded ? t.hideTranscript : t.showTranscript,
              onSelect: () => {
                const next = !expanded

                setExpanded(next)

                if (next && unread) {
                  control.markRead(messageId)
                }
              }
            },
            { icon: RefreshCw, label: t.restart, onSelect: () => control.restart(messageId) },
            {
              icon: isPlaying || isLoading ? IconPlayerPause : unavailable ? RefreshCw : IconPlayerPlay,
              label: isPlaying || isLoading ? t.pause : unavailable ? t.retryPlayback : isPaused ? t.resume : t.play,
              onSelect: () => control.toggle(messageId)
            },
            ...(quoteItem ? [quoteItem] : []),
            {
              checked: autoplay,
              icon: Volume2,
              label: t.autoplay,
              onSelect: () => control.setAutoplay(!autoplay)
            }
          ]}
          label={t.controls}
          onClose={closeMenu}
          position={menuPosition}
        />
      ) : null}
    </div>
  )
}
