import { useStore } from '@nanostores/react'
import { type ReactNode, useContext } from 'react'
import { flushSync } from 'react-dom'

import { useResolvedMediaSrc } from '@/features/media'
import { AlertCircle } from '@/shared/lib/icons'
import { requestResource } from '@/shared/lib/resource-request'
import { presentationPorts } from '@/shared/presentation-ports'
import { $locale } from '@/shared/store/locale'
import { notifyError } from '@/shared/store/notifications'
import { useStrings } from '@/shared/strings'
import { voicePlaybackKey } from '@ipc/contracts'
import type { MessageQuote, QuoteTarget } from '@protocol'

import { isMessageQuote } from '../../../../shared/chat-quote-data'
import { focusQuote, quoteCopy, quoteKey, QuoteStrip } from '../../../../shared/chat-quotes'

import type { ChatMessageBody, ChatMessageListItem } from './chat-runtime-types'
import { type ConversationViewController, useConversationView } from './conversation-view'
import { RevealHistoryContext } from './history-pages'
import { requestHistoryPage } from './session-history-cache'

const pendingJumps = new WeakMap<Element, { button: HTMLElement }>()

export function rowTarget(message: ChatMessageListItem, body: ChatMessageBody): QuoteTarget | null {
  if (!message.backendMessageId) {
    return null
  }

  return {
    message_id: message.backendMessageId,
    part: body.replyIndex !== undefined ? 'bubble' : body.paragraphIndex !== undefined ? 'text' : 'message',
    index: body.replyIndex ?? body.paragraphIndex ?? 0
  }
}

export async function selectQuote(controller: ConversationViewController, target: QuoteTarget): Promise<void> {
  const sessionId = controller.$chatSessionId.get()

  if (!sessionId || controller.$chatSessionReadOnly.get() || controller.$chatEditDraft.get()) {
    return
  }

  const request = { ...target }
  controller.$pendingQuote.set(request)
  controller.$quote.set(null)

  try {
    const quote = await requestResource('sessions.quote_preview', {
      path: { session_id: sessionId, message_id: target.message_id },
      query: { part: target.part, index: target.index }
    })

    if (
      !controller.isCurrent() ||
      controller.$chatSessionId.get() !== sessionId ||
      controller.$pendingQuote.get() !== request
    ) {
      return
    }

    if (!isMessageQuote(quote) || quote.kind === 'unavailable' || quoteKey(quote.target) !== quoteKey(request)) {
      throw new Error(quoteCopy[$locale.get()].unavailable)
    }

    controller.$quote.set(quote)
  } catch (error) {
    if (controller.isCurrent() && controller.$pendingQuote.get() === request) {
      notifyError(error, quoteCopy[$locale.get()].unavailable)
    }
  } finally {
    if (controller.$pendingQuote.get() === request) {
      controller.$pendingQuote.set(null)
    }
  }
}

export function ChatQuoteStrip({ quote, onRemove }: { quote: MessageQuote; onRemove?: () => void }) {
  const { controller } = useConversationView()
  const reveal = useContext(RevealHistoryContext)
  const copy = quoteCopy[useStore($locale)]
  const assistantName = useStore(presentationPorts().$companionName)
  const companion = useStore(controller.$chatSessionPresetId) === 'companion'
  const mediaError = useStrings().chat.media.loadFailed
  const media = useResolvedMediaSrc({ type: 'image', url: quote.image_url ?? '' })

  async function open(button: HTMLElement): Promise<void> {
    const root = button.closest('[data-surface]')

    if (!root || pendingJumps.get(root)?.button === button) {
      return
    }

    pendingJumps.delete(root)
    flushSync(() => reveal(quote.target.message_id))

    if (focusQuote(root, quote.target)) {
      return
    }

    const sessionId = controller.$chatSessionId.get()

    if (!sessionId) {
      return
    }

    const revision = controller.historyRevision()
    const jump = { button }
    pendingJumps.set(root, jump)

    const current = () =>
      pendingJumps.get(root) === jump &&
      button.isConnected &&
      controller.isCurrent() &&
      controller.$chatSessionId.get() === sessionId &&
      controller.historyRevision() === revision

    try {
      const page = await requestHistoryPage(sessionId, { around_id: quote.target.message_id })

      if (!current()) {
        return
      }

      flushSync(() => {
        controller.mergeHistoryPage(page.messages)
        reveal(quote.target.message_id)
      })

      if (!focusQuote(root, quote.target)) {
        notifyError(new Error(copy.unavailable), copy.unavailable)
      }
    } catch (error) {
      if (current()) {
        notifyError(error, copy.unavailable)
      }
    } finally {
      if (pendingJumps.get(root) === jump) {
        pendingJumps.delete(root)
      }
    }
  }

  return (
    <QuoteStrip
      assistantName={companion ? assistantName : undefined}
      copy={copy}
      onOpen={onRemove ? undefined : el => void open(el)}
      onRemove={onRemove}
      quote={quote}
      thumbnail={
        quote.image_url && (
          <span className="grid size-[2.4rem] shrink-0 place-items-center rounded-md bg-fill-faint">
            {media.src ? (
              <img alt="" onError={media.onError} src={media.src} />
            ) : (
              media.status === 'failed' && <AlertCircle aria-label={mediaError} role="img" size={16} />
            )}
          </span>
        )
      }
    />
  )
}

export function QuoteFrame({
  target,
  children,
  inboxPosition
}: {
  target: QuoteTarget | null
  children: ReactNode
  inboxPosition?: string
}) {
  if (!target) {
    return <>{children}</>
  }

  const key = quoteKey(target)

  return (
    <div
      className="sa-quote-unit"
      data-attachment-index={target.part === 'attachment' ? target.index : undefined}
      data-inbox-position={inboxPosition}
      data-message-key={
        target.part === 'attachment'
          ? undefined
          : target.part === 'bubble'
            ? voicePlaybackKey(target.message_id, target.index)
            : key
      }
      data-quote-key={key}
      data-quote-message={target.message_id}
    >
      {children}
    </div>
  )
}
