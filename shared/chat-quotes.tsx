import './chat-quotes.css'

import type { ReactNode } from 'react'

import type { CompanionBubble, MessageQuote, QuoteTarget } from './protocol'

export const quoteCopy = {
  zh: {
    quote: '引用',
    loading: '正在读取引用…',
    remove: '取消引用',
    open: '查看原消息',
    unavailable: '原消息已不可用',
    user: '你',
    assistant: '对方',
    system: '系统',
    text: '文字',
    image: '图片',
    video: '视频',
    audio: '音频',
    voice: '语音',
    link: '链接',
    status: '状态',
    pending: '作品正在准备中',
    unknown: '作品的结果待确认',
    submissionUnconfirmed: '视频提交结果无法确认，本次制作已结束',
    replyInterrupted: '这次回复中断了。',
    failed: '这次没有可查看的作品。'
  },
  en: {
    quote: 'Quote',
    loading: 'Loading quote…',
    remove: 'Remove quote',
    open: 'View original message',
    unavailable: 'Original message unavailable',
    user: 'You',
    assistant: 'Assistant',
    system: 'System',
    text: 'Text',
    image: 'Image',
    video: 'Video',
    audio: 'Audio',
    voice: 'Voice',
    link: 'Link',
    status: 'Status',
    pending: 'Preparing the attachment',
    unknown: 'Awaiting the result',
    submissionUnconfirmed: 'The video request could not be confirmed. This attempt has ended.',
    replyInterrupted: 'The reply was interrupted.',
    failed: 'No attachment was available this time.'
  }
}

export type QuoteCopy = typeof quoteCopy.zh

export function quoteKey(target: QuoteTarget): string {
  return [target.message_id, target.part, target.index].join('-')
}

export function focusQuote(root: ParentNode | null, target: QuoteTarget): boolean {
  const element =
    root?.querySelector<HTMLElement>(`[data-quote-key="${CSS.escape(quoteKey(target))}"]`) ??
    (target.part === 'message'
      ? root?.querySelector<HTMLElement>(`[data-quote-message="${CSS.escape(target.message_id)}"]`)
      : null)
  if (!element) {
    return false
  }
  element.scrollIntoView({ block: 'center' })
  element.tabIndex = -1
  element.focus({ preventScroll: true })
  element.animate([{ outline: '2px solid currentColor' }, { outline: '2px solid transparent' }], { duration: 1200 })
  return true
}

export function LoadingQuote({ copy, onRemove }: { copy: QuoteCopy; onRemove: () => void }) {
  return (
    <div className="sa-quote-strip">
      <span role="status">{copy.loading}</span>
      <button aria-label={copy.remove} className="sa-quote-remove" onClick={onRemove} type="button">
        ×
      </button>
    </div>
  )
}

export function QuoteStrip({
  quote,
  copy,
  thumbnail,
  onOpen,
  onRemove,
  assistantName
}: {
  quote: MessageQuote
  copy: QuoteCopy
  thumbnail?: ReactNode
  assistantName?: string
  onOpen?: (element: HTMLElement) => void
  onRemove?: () => void
}) {
  const missing = quote.kind === 'unavailable'
  const author = quote.author === 'assistant' && assistantName ? assistantName : quote.author ? copy[quote.author] : ''
  const content = (
    <>
      {thumbnail}
      <span>
        {author && <strong>{author}</strong>}
        {quote.excerpt || copy[quote.kind]}
      </span>
    </>
  )
  return (
    <div className="sa-quote-strip">
      {onOpen && !missing ? (
        <button onClick={event => onOpen(event.currentTarget)} title={copy.open} type="button">
          {content}
        </button>
      ) : (
        <span>{content}</span>
      )}
      {onRemove && (
        <button aria-label={copy.remove} className="sa-quote-remove" onClick={onRemove} type="button">
          ×
        </button>
      )}
    </div>
  )
}

export function companionMediaSummary(
  bubbles: Array<CompanionBubble | undefined>,
  hasContent = false
): { index: number; state: 'pending' | 'unknown' | 'failed' | 'submissionUnconfirmed' } | null {
  let failed: { index: number; state: 'failed' | 'submissionUnconfirmed' } | null = null
  let waiting = -1
  let pending = false
  for (const [index, bubble] of bubbles.entries()) {
    if (!bubble) {
      continue
    }
    if (bubble.type !== 'image' && bubble.type !== 'video') {
      hasContent = true
      continue
    }
    if (bubble.status === 'pending' || bubble.status === 'result_unknown') {
      if (waiting < 0 || (!pending && bubble.status === 'pending')) {
        waiting = index
      }
      pending ||= bubble.status === 'pending'
    } else if (bubble.status === 'ready' && !bubble.followup) {
      hasContent = true
    } else if (bubble.status === 'failed' && !bubble.followup && !failed) {
      failed = { index, state: bubble.error_code === 'submission_unconfirmed' ? 'submissionUnconfirmed' : 'failed' }
    } else if (bubble.followup) {
      hasContent = true
    }
  }
  if (waiting >= 0) {
    return { index: waiting, state: pending ? 'pending' : 'unknown' }
  }
  return hasContent ? null : failed
}
