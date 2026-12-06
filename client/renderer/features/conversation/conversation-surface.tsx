import { useStore } from '@nanostores/react'
import type React from 'react'
import { type RefObject, useEffect, useMemo, useRef, useState } from 'react'

import { requestResource } from '@/shared/lib/resource-request'
import { cn } from '@/shared/lib/utils'
import { presentationPorts } from '@/shared/presentation-ports'
import { $whisperOpen } from '@/shared/store/chat-visibility'
import { $gatewayState } from '@/shared/store/gateway'
import { $locale } from '@/shared/store/locale'
import { notifyError } from '@/shared/store/notifications'
import { $surfaceOpen, $surfaceOpenVisible, $surfaceRole } from '@/shared/store/surfaces'
import { useStrings } from '@/shared/strings'

import { focusMediaDelivery, isNewMessage, observeProactiveMessages } from '../../../../shared/companion-inbox'
import { isResourceIdAtLeast } from '../../../../shared/resource-id'

import { type ConversationVariant, MessageBubble } from './chat-dock-message-bubble'
import { CompanionAvatar } from './companion-avatar'
import { collectTimeDividerIds } from './conversation-time'
import { useConversationView } from './conversation-view'
import { createVisibleMessageList, isMessageGroupRow } from './message-presentation'
import { consumePendingMessages, markProactiveRead, pendingMessages, syncMediaDelivery } from './pending-messages'
import { conversationVoiceSink } from './voice-link'

interface ConversationSurfaceProps {
  className?: string
  groupAvatars?: boolean
  reveal?: { key: string; request: number }
  scrollRef: RefObject<HTMLDivElement | null>
  variant?: ConversationVariant
}

function scrollToBottom(el: HTMLElement | null): void {
  el?.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
}

function firstMessageBelow(container: HTMLDivElement, top: number): HTMLElement | undefined {
  const rows = container.querySelectorAll<HTMLElement>('[data-message-key]')
  let start = 0
  let end = rows.length

  // 消息行按文档顺序垂直排列，底边单调递增。
  while (start < end) {
    const middle = Math.floor((start + end) / 2)

    if (rows[middle].getBoundingClientRect().bottom > top) {
      end = middle
    } else {
      start = middle + 1
    }
  }

  return rows[start]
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
    $chatStreamingTick,
    $chatTurnInFlight,
    $lastAssistantStreaming,
    $pendingPromptBatch,
    $scrollAnchor
  } = view.controller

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
      const page = await requestResource('sessions.get_session_history', {
        path: { session_id: sessionId },
        query: { before_id: olderCursor, limit: 60 }
      })

      if (
        !root.isConnected ||
        !view.runtime.isCurrent() ||
        view.runtime.$chatSessionId.get() !== sessionId ||
        view.runtime.historyRevision() !== revision ||
        view.runtime.$olderCursor.get() !== olderCursor
      ) {
        return
      }

      const height = root.scrollHeight
      followBottom.current = false
      view.runtime.mergeHistoryPage(page.messages)
      view.runtime.$olderCursor.set(page.next_cursor)
      requestAnimationFrame(() => {
        if (root.isConnected) {
          root.scrollTop += root.scrollHeight - height
        }
      })
    } catch (error) {
      notifyError(error, dict.chat.nav.loadFailed)
    } finally {
      setLoadingOlder(false)
    }
  }

  const locked = useStore(presentationPorts().$screenLocked)
  const sessionId = useStore($chatSessionId)
  const historyHydrated = useStore(view.runtime.$historyHydrated)
  useEffect(() => {
    if (view.scoped || variant !== 'companion') {
      return
    }

    conversationVoiceSink().setVisible(true)

    return () => conversationVoiceSink().setVisible(false)
  }, [sessionId, variant, view.scoped])
  const pending = useStore(pendingMessages.$atom)
  const surfaceOpen = useStore($surfaceOpen)
  const surfaceOpenVisible = useStore($surfaceOpenVisible)
  const surfaceRole = useStore($surfaceRole)
  const whisperOpen = useStore($whisperOpen)

  const readable =
    !locked &&
    view.eligible &&
    historyHydrated &&
    (view.scoped ||
      (surfaceRole === 'sprite' && whisperOpen && !surfaceOpen) ||
      (surfaceRole === 'main' && surfaceOpen && surfaceOpenVisible))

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
  }, [sessionId, readable, list, scrollRef])
  const editing = useStore($chatEditDraft)
  const lastAssistantStreaming = useStore($lastAssistantStreaming)
  const chatTurnInFlight = useStore($chatTurnInFlight)
  const pendingPromptBatch = useStore($pendingPromptBatch)
  const gatewayState = useStore($gatewayState)

  // 编辑消息时正文只留在输入框，本视图隐藏原消息；共享 store 不动，取消编辑即恢复。
  const visibleList = editing
    ? list.filter(item => !(item.role === 'user' && item.backendMessageId === editing.sourceMessageId))
    : list

  const isTurnPendingOrInFlight = pendingPromptBatch.length > 0 || chatTurnInFlight
  const showTyping = isTurnPendingOrInFlight && !lastAssistantStreaming && gatewayState === 'open'
  const revealed = useRef<number | null>(null)
  const previousSession = useRef<string | null>(null)
  const followBottom = useRef(true)

  async function revealDelivery(): Promise<void> {
    const root = scrollRef.current

    if (!root || !sessionId || !deliveryId || !deliveryPosition) {
      return
    }

    followBottom.current = false

    if (focusMediaDelivery(root, deliveryId, deliveryPosition)) {
      return
    }

    if (await syncMediaDelivery({ session_id: sessionId, message_id: deliveryId, inbox_position: deliveryPosition })) {
      requestAnimationFrame(() => {
        if (root.isConnected) {
          focusMediaDelivery(root, deliveryId, deliveryPosition)
        }
      })
    }
  }

  useEffect(() => {
    if (!view.eligible) {
      previousSession.current = null
    }
  }, [view.eligible])

  // 一帧内的流式增量共享一次布局读取和跟滚。
  useEffect(() => {
    if (!view.eligible) {
      return
    }

    let frame: number | undefined

    const stop = $chatStreamingTick.listen(() => {
      if (!followBottom.current || frame !== undefined) {
        return
      }

      frame = requestAnimationFrame(() => {
        frame = undefined

        if (followBottom.current) {
          scrollToBottom(scrollRef.current)
        }
      })
    })

    return () => {
      stop()

      if (frame !== undefined) {
        cancelAnimationFrame(frame)
      }
    }
  }, [$chatStreamingTick, scrollRef, view.eligible])

  // 挂载与列表长度变化同样需要跟滚。
  useEffect(() => {
    const element = scrollRef.current

    if (!element || !view.eligible) {
      return
    }

    if (previousSession.current !== sessionId) {
      const anchor = $scrollAnchor.get()

      if (anchor && !anchor.followBottom && list.length === 0 && !historyHydrated) {
        return
      }

      previousSession.current = sessionId
      followBottom.current = anchor?.followBottom ?? true

      if (anchor && !anchor.followBottom) {
        const target = anchor.messageKey
          ? element.querySelector<HTMLElement>(`[data-message-key="${CSS.escape(anchor.messageKey)}"]`)
          : null

        element.scrollTo({
          top: target
            ? element.scrollTop +
              target.getBoundingClientRect().top -
              element.getBoundingClientRect().top -
              anchor.offset
            : anchor.top
        })
      }
    }

    if (reveal && revealed.current !== reveal.request) {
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
    }
  }, [list, reveal, scrollRef, sessionId, view.eligible, $scrollAnchor, historyHydrated])

  const showTimeSet = useMemo(() => collectTimeDividerIds(visibleList), [visibleList])
  const lastVisible = visibleList.at(-1)

  return (
    <div
      className={cn('space-y-3', className ?? 'flex-1 overflow-y-auto px-4 py-4')}
      data-group-avatars={groupAvatars || undefined}
      data-surface={variant}
      onScroll={event => {
        if (!view.eligible) {
          return
        }

        const element = event.currentTarget

        followBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 64

        if (followBottom.current) {
          $scrollAnchor.set({ followBottom: true, offset: 0, top: element.scrollTop })

          return
        }

        const surfaceTop = element.getBoundingClientRect().top

        const anchor = firstMessageBelow(element, surfaceTop)

        $scrollAnchor.set({
          messageKey: anchor?.dataset.messageKey,
          offset: anchor ? anchor.getBoundingClientRect().top - surfaceTop : 0,
          top: element.scrollTop,
          followBottom: followBottom.current
        })
      }}
      ref={scrollRef}
    >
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
          {locale === 'zh' ? '查看更早的消息' : 'View earlier messages'}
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
      {visibleList.map((item, index) => {
        const previous = visibleList[index - 1]
        const grouped = groupAvatars && item.role === 'assistant' && isMessageGroupRow(item)

        const continued =
          grouped && previous?.role === 'assistant' && isMessageGroupRow(previous) && !showTimeSet.has(item.id)

        return (
          <MessageBubble
            avatar={grouped ? (continued ? 'reserve' : 'show') : undefined}
            firstOfMessage={!item.backendMessageId || previous?.backendMessageId !== item.backendMessageId}
            key={item.id}
            lastOfMessage={!item.backendMessageId || visibleList[index + 1]?.backendMessageId !== item.backendMessageId}
            message={item}
            showTimeLabel={showTimeSet.has(item.id)}
            variant={variant}
          />
        )
      })}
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
  )
}
