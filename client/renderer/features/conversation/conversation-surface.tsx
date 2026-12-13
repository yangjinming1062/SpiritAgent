import { useStore } from '@nanostores/react'
import { computed } from 'nanostores'
import type React from 'react'
import { type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'

import { cn } from '@/shared/lib/utils'
import { $gatewayState } from '@/shared/store/gateway'
import { $locale } from '@/shared/store/locale'
import { notify, notifyError } from '@/shared/store/notifications'
import { useStrings } from '@/shared/strings'
import type { ConversationScrollAnchor } from '@client-shared/ipc/ui-state'

import { focusMediaDelivery, isNewMessage, observeProactiveMessages } from '../../../../shared/companion-inbox'
import { isResourceIdAtLeast } from '../../../../shared/resource-id'

import { type ConversationVariant, MessageBubble } from './chat-dock-message-bubble'
import { CompanionAvatar } from './companion-avatar'
import { collectTimeDividerIds } from './conversation-time'
import { useConversationView } from './conversation-view'
import { firstMessageBelow, nearBottom, RevealHistoryContext, useHistoryPages } from './history-pages'
import { createVisibleMessageList, isMessageGroupRow } from './message-presentation'
import { consumePendingMessages, markProactiveRead, pendingMessages, syncMediaDelivery } from './pending-messages'
import { requestHistoryPage } from './session-history-cache'

interface ConversationSurfaceProps {
  className?: string
  groupAvatars?: boolean
  reveal?: { key: string; request: number }
  scrollRef: RefObject<HTMLDivElement | null>
  variant?: ConversationVariant
}

function scrollToBottom(el: HTMLElement | null): void {
  if (el) {
    el.scrollTop = el.scrollHeight
  }
}

function restorePosition(element: HTMLElement, anchor: ConversationScrollAnchor) {
  const target = anchor.messageKey
    ? element.querySelector<HTMLElement>(`[data-message-key="${CSS.escape(anchor.messageKey)}"]`)
    : null

  if (!target) {
    element.scrollTop = anchor.top

    return
  }

  const rect = target.getBoundingClientRect()
  // 变宽或换窗后气泡高度不同，保持长段落中正在阅读的比例。
  const offset = anchor.offset < 0 && anchor.height ? (anchor.offset * rect.height) / anchor.height : anchor.offset
  element.scrollTop += rect.top - element.getBoundingClientRect().top - Math.max(1 - rect.height, offset)
}

export function ConversationSurface({
  className,
  groupAvatars = false,
  reveal,
  scrollRef,
  variant = 'companion'
}: ConversationSurfaceProps): React.JSX.Element {
  const view = useConversationView()

  const {
    $chatEditDraft,
    $chatMessageList,
    $chatMessageBodies,
    $chatSessionId,
    $chatTurnInFlight,
    $lastAssistantStreaming,
    $pendingPromptBatch,
    $scrollAnchor
  } = view.controller

  const retryable = useStore(view.controller.$retryableAssistantMessage)?.id
  const replaceable = useStore(view.controller.$replaceableAssistantMessage)?.id
  const replacing = useStore(view.controller.$replacingReplyMessageId)
  const readOnly = useStore(view.controller.$chatSessionReadOnly)
  const olderCursor = useStore(view.runtime.$olderCursor)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const locale = useStore($locale)

  async function loadOlder(): Promise<void> {
    const root = scrollRef.current

    if (loadingOlder || !sessionId || !olderCursor || !root) {
      return
    }

    setLoadingOlder(true)
    const revision = view.runtime.historyRevision()

    try {
      const page = await requestHistoryPage(sessionId, { before_id: olderCursor, limit: 60 })

      if (
        !root.isConnected ||
        !view.runtime.isCurrent() ||
        view.runtime.$chatSessionId.get() !== sessionId ||
        view.runtime.historyRevision() !== revision ||
        view.runtime.$olderCursor.get() !== olderCursor
      ) {
        return
      }

      const top = root.scrollTop
      const height = root.scrollHeight
      followBottom.current = false
      flushSync(() => {
        view.runtime.mergeHistoryPage(page.messages, olderCursor)
        view.runtime.$olderCursor.set(page.next_cursor)
      })
      // 浏览器可能已按首个可见元素补偿过一次，基准必须取插入前的位置。
      root.scrollTop = top + root.scrollHeight - height
    } catch (error) {
      notifyError(error, dict.chat.nav.loadFailed)
    } finally {
      setLoadingOlder(false)
    }
  }

  const sessionId = useStore($chatSessionId)
  const historyHydrated = useStore(view.runtime.$historyHydrated)
  const pending = useStore(pendingMessages.$atom)
  const readable = view.eligible

  useEffect(() => {
    if (readable && sessionId && pending.some(item => item.sessionId === sessionId && !item.messageId)) {
      consumePendingMessages(sessionId)
    }
  }, [sessionId, readable, pending])
  const dict = useStrings()

  const $visibleMessages = useMemo(
    () => createVisibleMessageList($chatMessageList, $chatMessageBodies, variant),
    [$chatMessageList, $chatMessageBodies, variant]
  )

  const list = useStore($visibleMessages)

  const $rows = useMemo(
    () =>
      computed([$visibleMessages, $chatEditDraft], (rows, draft) =>
        draft ? rows.filter(item => !(item.role === 'user' && item.backendMessageId === draft.sourceMessageId)) : rows
      ),
    [$visibleMessages, $chatEditDraft]
  )

  const visibleList = useStore($rows)
  const { pages, followBottom, expand, revealRow } = useHistoryPages($rows, scrollRef, view.visible)

  const unread = pending.find(
    item =>
      item.sessionId === sessionId &&
      item.messageId &&
      item.inboxPosition &&
      isNewMessage(item.inboxPosition, item.messageId)
  )

  const deliveryId = unread?.messageId
  const deliveryPosition = unread?.inboxPosition

  const loadedDelivery =
    deliveryId &&
    deliveryPosition &&
    isResourceIdAtLeast(list.find(row => row.backendMessageId === deliveryId)?.inboxPosition, deliveryPosition)

  useEffect(() => {
    if (readable && sessionId && deliveryId && deliveryPosition && !loadedDelivery) {
      void syncMediaDelivery({ session_id: sessionId, message_id: deliveryId, inbox_position: deliveryPosition })
    }
  }, [readable, sessionId, deliveryId, deliveryPosition, loadedDelivery])
  useEffect(() => {
    const root = scrollRef.current

    if (!readable || !sessionId || !root) {
      return
    }

    return observeProactiveMessages(root, id => markProactiveRead(sessionId, id))
  }, [sessionId, readable, list, scrollRef, pages])
  const editing = useStore($chatEditDraft)
  const lastAssistantStreaming = useStore($lastAssistantStreaming)
  const chatTurnInFlight = useStore($chatTurnInFlight)
  const pendingPromptBatch = useStore($pendingPromptBatch)
  const gatewayState = useStore($gatewayState)

  const anchorRows = useRef<NodeListOf<HTMLElement> | null>(null)

  const isTurnPendingOrInFlight = pendingPromptBatch.length > 0 || chatTurnInFlight
  const showTyping = isTurnPendingOrInFlight && !lastAssistantStreaming && gatewayState === 'open'
  const revealed = useRef<number | null>(null)
  const previousSession = useRef<string | null>(null)
  const lastWidth = useRef(0)

  const rememberPosition = useCallback(
    (element: HTMLElement) => {
      const width = element.clientWidth

      if (!width || !element.clientHeight) {
        return
      }

      if (lastWidth.current && width !== lastWidth.current) {
        const saved = $scrollAnchor.get()

        if (followBottom.current) {
          scrollToBottom(element)
        } else if (saved?.messageKey) {
          restorePosition(element, saved)
        }
      }

      lastWidth.current = width
      followBottom.current = nearBottom(element)

      if (followBottom.current) {
        $scrollAnchor.set({ followBottom: true, offset: 0, top: element.scrollTop })

        return
      }

      const surfaceTop = element.getBoundingClientRect().top

      anchorRows.current ??= element.querySelectorAll<HTMLElement>('[data-message-key]')
      const anchor = firstMessageBelow(anchorRows.current, surfaceTop)
      const rect = anchor?.getBoundingClientRect()
      const offset = rect ? rect.top - surfaceTop : 0

      $scrollAnchor.set({
        messageKey: offset < element.clientHeight ? anchor?.dataset.messageKey : undefined,
        height: rect?.height || undefined,
        offset,
        top: element.scrollTop,
        followBottom: followBottom.current
      })
    },
    [$scrollAnchor, followBottom]
  )

  async function revealDelivery(): Promise<void> {
    const root = scrollRef.current

    if (!root || !sessionId || !deliveryId || !deliveryPosition) {
      return
    }

    followBottom.current = false

    flushSync(() => revealRow(deliveryId))

    if (focusMediaDelivery(root, deliveryId, deliveryPosition)) {
      return
    }

    if (await syncMediaDelivery({ session_id: sessionId, message_id: deliveryId, inbox_position: deliveryPosition })) {
      requestAnimationFrame(() => {
        if (root.isConnected && root === scrollRef.current) {
          flushSync(() => revealRow(deliveryId))

          if (!focusMediaDelivery(root, deliveryId, deliveryPosition)) {
            notify({ kind: 'error', message: dict.chat.media.loadFailed })
          }
        }
      })
    } else if (
      root.isConnected &&
      pendingMessages
        .get()
        .some(
          note =>
            note.sessionId === sessionId && note.messageId === deliveryId && note.inboxPosition === deliveryPosition
        )
    ) {
      notify({ kind: 'error', message: dict.chat.media.loadFailed })
    }
  }

  useEffect(() => {
    if (!view.eligible) {
      previousSession.current = null
    }
  }, [view.eligible])

  // 消息换行、媒体解码和输入区伸缩都可能改变底部，无需逐个订阅文本增量。
  const content = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const viewport = scrollRef.current

    if (!view.eligible || !viewport || !content.current) {
      return
    }

    const observer = new ResizeObserver(() => {
      if (followBottom.current) {
        scrollToBottom(viewport)
      } else if (viewport.clientWidth !== lastWidth.current) {
        rememberPosition(viewport)
      }
    })

    observer.observe(viewport)
    observer.observe(content.current)

    return () => observer.disconnect()
  }, [scrollRef, view.eligible, followBottom, rememberPosition])

  useLayoutEffect(() => {
    anchorRows.current = null
    const element = scrollRef.current

    if (!element || !view.eligible) {
      return
    }

    if (previousSession.current !== sessionId) {
      const anchor = $scrollAnchor.get()

      if (anchor && !anchor.followBottom && list.length === 0 && !historyHydrated) {
        return
      }

      if (anchor?.messageKey && !anchor.followBottom && revealRow(anchor.messageKey.split(/[:-]/, 1)[0])) {
        return
      }

      previousSession.current = sessionId
      followBottom.current = anchor?.followBottom ?? true

      lastWidth.current = element.clientWidth

      if (anchor && !anchor.followBottom) {
        restorePosition(element, anchor)
      }
    }

    if (reveal && revealed.current !== reveal.request) {
      if (revealRow(reveal.key.split(/[:-]/, 1)[0])) {
        return
      }

      const target = element.querySelector<HTMLElement>(`[data-message-key="${CSS.escape(reveal.key)}"]`)

      if (target) {
        element.scrollTo({
          top:
            element.scrollTop +
            target.getBoundingClientRect().top -
            element.getBoundingClientRect().top -
            (element.clientHeight - target.offsetHeight) / 2
        })
        revealed.current = reveal.request
        followBottom.current = false

        return
      }
    }

    if (followBottom.current) {
      scrollToBottom(element)
    } else {
      rememberPosition(element)
    }
  }, [
    rememberPosition,
    followBottom,
    list,
    visibleList,
    reveal,
    scrollRef,
    sessionId,
    view.eligible,
    $scrollAnchor,
    historyHydrated,
    pages,
    revealRow
  ])

  const lastVisible = visibleList.at(-1)

  const earlier = locale === 'zh' ? '查看更早的消息' : 'View earlier messages'

  const showTimeSet = useMemo(() => collectTimeDividerIds(visibleList), [visibleList])

  const bubbles = useMemo(() => {
    return pages.map(page => (
      <div className="space-y-3" data-history-page={page.key} key={page.key}>
        {page.open ? (
          page.rows.map((item, offset) => {
            const index = page.start + offset
            const previous = visibleList[index - 1]
            const grouped = groupAvatars && item.role === 'assistant' && isMessageGroupRow(item)

            const continued =
              grouped && previous?.role === 'assistant' && isMessageGroupRow(previous) && !showTimeSet.has(item.id)

            return (
              <MessageBubble
                avatar={grouped ? (continued ? 'reserve' : 'show') : undefined}
                controller={view.controller}
                eligible={view.eligible}
                firstOfMessage={!item.backendMessageId || previous?.backendMessageId !== item.backendMessageId}
                key={item.id}
                lastOfMessage={
                  !item.backendMessageId || visibleList[index + 1]?.backendMessageId !== item.backendMessageId
                }
                message={item}
                quotable={!readOnly && !editing}
                replaceable={replaceable === item.id}
                replacing={replacing === item.backendMessageId}
                retryable={retryable === item.id}
                showTimeLabel={showTimeSet.has(item.id)}
                variant={variant}
              />
            )
          })
        ) : (
          <button
            className="block w-full text-center text-xs text-muted"
            data-deferred-page={page.key}
            onClick={() => expand(candidate => candidate === page)}
            style={{ height: page.height }}
            type="button"
          >
            {earlier}
          </button>
        )}
      </div>
    ))
  }, [
    pages,
    showTimeSet,
    expand,
    earlier,
    visibleList,
    groupAvatars,
    variant,
    view.controller,
    view.eligible,
    readOnly,
    editing,
    retryable,
    replaceable,
    replacing
  ])

  return (
    <div
      className={className ?? 'flex-1 overflow-y-auto px-4 py-4'}
      data-group-avatars={groupAvatars || undefined}
      data-surface={variant}
      onScroll={event => {
        if (view.eligible) {
          rememberPosition(event.currentTarget)
        }
      }}
      ref={scrollRef}
    >
      <div className="@container space-y-3" ref={content}>
        {readable && deliveryId && deliveryPosition && (
          <button className="sa-inbox-jump" onClick={() => void revealDelivery()} type="button">
            {locale === 'zh' ? '查看新到的作品' : 'View new attachments'}
          </button>
        )}
        {olderCursor && (
          <button
            className="mx-auto block rounded px-2 py-1 text-xs text-muted hover:underline"
            disabled={loadingOlder}
            onClick={() => void loadOlder()}
            type="button"
          >
            {earlier}
          </button>
        )}
        {list.length === 0 && (
          <div className="flex flex-1 items-center justify-center py-10 pointer-events-none select-none">
            <span
              className={cn(
                'text-center text-sm',
                variant === 'companion'
                  ? 'inline-flex items-center gap-2 rounded-full border border-line-hairline bg-surface-card/75 px-4 py-1.5 text-xs text-strong/90 shadow-sm backdrop-blur-xl backdrop-saturate-180'
                  : 'text-faint'
              )}
            >
              {dict.chat.emptyHint}
            </span>
          </div>
        )}
        <RevealHistoryContext value={revealRow}>{bubbles}</RevealHistoryContext>
        {showTyping && (
          <div className="flex shrink-0 items-start gap-2.5">
            {groupAvatars && lastVisible?.role === 'assistant' && isMessageGroupRow(lastVisible) ? (
              <span aria-hidden="true" className="w-8 shrink-0" />
            ) : (
              (groupAvatars || variant === 'assistant') && <CompanionAvatar />
            )}
            <div
              className={
                variant === 'assistant'
                  ? 'flex items-center gap-1.5 rounded-2xl border border-line-standard bg-surface-card px-4 py-3 shadow-xs backdrop-blur-md'
                  : 'rounded-2xl border border-line-hairline bg-surface-card px-3.5 py-2.5 text-faint'
              }
            >
              {variant === 'assistant' ? (
                <>
                  <span className="size-1.5 animate-bounce rounded-full bg-blue-400 [animation-delay:-0.3s]" />
                  <span className="size-1.5 animate-bounce rounded-full bg-blue-400 [animation-delay:-0.15s]" />
                  <span className="size-1.5 animate-bounce rounded-full bg-blue-400" />
                </>
              ) : (
                dict.chat.typing
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
