import { useStore } from '@nanostores/react'
import type { ReactNode } from 'react'
import { flushSync } from 'react-dom'

import { useResolvedMediaSrc } from '@/features/media'
import { requestResource } from '@/shared/lib/resource-request'
import { presentationPorts } from '@/shared/presentation-ports'
import { $locale } from '@/shared/store/locale'
import { notifyError } from '@/shared/store/notifications'
import type { MessageQuote, QuoteTarget } from '@protocol'

import { focusQuote, quoteCopy, quoteKey, QuoteStrip } from '../../../../shared/chat-quotes'

import type { ChatMessageBody, ChatMessageListItem } from './chat-runtime-types'
import { type ConversationViewController, useConversationView } from './conversation-view'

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

    if (quote.kind === 'unavailable') {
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
  const copy = quoteCopy[useStore($locale)]
  const assistantName = useStore(presentationPorts().$companionName)
  const companion = useStore(controller.$chatSessionPresetId) === 'companion'
  const media = useResolvedMediaSrc({ type: 'image', url: quote.image_url ?? '' })

  async function open(button: HTMLElement): Promise<void> {
    const root = button.closest('[data-surface]')

    if (focusQuote(root, quote.target)) {
      return
    }

    const sessionId = controller.$chatSessionId.get()

    if (!sessionId || !root) {
      return
    }

    const revision = controller.captureHistorySync().historyRevision

    try {
      const page = await requestResource('sessions.get_session_history', {
        path: { session_id: sessionId },
        query: { around_id: quote.target.message_id }
      })

      if (
        !root.isConnected ||
        !controller.isCurrent() ||
        controller.$chatSessionId.get() !== sessionId ||
        controller.captureHistorySync().historyRevision !== revision
      ) {
        return
      }

      flushSync(() => controller.mergeHistoryPage(page.messages))

      if (!focusQuote(root, quote.target)) {
        notifyError(new Error(copy.unavailable), copy.unavailable)
      }
    } catch (error) {
      notifyError(error, copy.unavailable)
    }
  }

  return (
    <QuoteStrip
      assistantName={companion ? assistantName : undefined}
      copy={copy}
      onOpen={onRemove ? undefined : el => void open(el)}
      onRemove={onRemove}
      quote={quote}
      thumbnail={media.status === 'ready' ? <img alt="" src={media.src} /> : undefined}
    />
  )
}

export function QuoteFrame({
  target,
  children,
  special = false,
  inboxPosition
}: {
  target: QuoteTarget | null
  children: ReactNode
  special?: boolean
  inboxPosition?: string
}) {
  const { controller } = useConversationView()
  const copy = quoteCopy[useStore($locale)]
  const readOnly = useStore(controller.$chatSessionReadOnly)
  const editing = useStore(controller.$chatEditDraft)

  if (!target) {
    return <>{children}</>
  }

  const allowed = !readOnly && !editing

  return (
    <div
      className="sa-quote-unit"
      data-attachment-index={target.part === 'attachment' ? target.index : undefined}
      data-inbox-position={inboxPosition}
      data-quote-key={quoteKey(target)}
      data-quote-message={target.message_id}
      onContextMenu={
        special && allowed
          ? event => {
              event.preventDefault()
              event.stopPropagation()
              void selectQuote(controller, target)
            }
          : undefined
      }
    >
      {children}
      {allowed && (
        <button className="sa-quote-action" onClick={() => void selectQuote(controller, target)} type="button">
          {copy.quote}
        </button>
      )}
    </div>
  )
}
