import type { ReactElement } from 'react'
import { useRef } from 'react'

import { companionMediaSummary, quoteCopy, QuoteStrip } from '../shared/chat-quotes'
import { multimodalParts } from '../shared/message-content'
import type { QuoteTarget } from '../shared/protocol'

import type { RemoteApi } from './api'
import { QuoteUnit } from './QuoteUnit'
import { useTask } from './tasks'
import { TopicLink } from './TopicLink'
import type { CompanionBubble, SessionMessage } from './types'
import { Media, Notice, pauseMedia, timestamp, videoQueueText } from './ui'

export function Message({
  message,
  api,
  refresh,
  userId,
  device,
  onReplaceBubble,
  replace,
  replacing,
  replaceDisabled,
  companion,
  assistantName,
  selectQuote,
  openQuote
}: {
  message: SessionMessage
  api: RemoteApi
  refresh: () => void
  userId: string
  device: string
  onReplaceBubble: (bubbleIndex: number, bubble: CompanionBubble) => void
  replace?: () => void
  replacing?: boolean
  replaceDisabled?: boolean
  companion: boolean
  assistantName?: string
  selectQuote?: (target: QuoteTarget) => void
  openQuote: (target: QuoteTarget) => void
}): ReactElement {
  const content = typeof message.content === 'string' ? message.content : ''
  const parts = message.content_type === 'multimodal_v1' ? multimodalParts(content) : null

  const firstText = parts?.findIndex(part => part.type === 'text')
  const combinedText = parts
    ?.filter(part => part.type === 'text')
    .map(part => part.text)
    .join('\n')
  const whole: QuoteTarget = { message_id: message.id, part: 'message', index: 0 }
  const readPosition = message.inbox_position ?? (message.subtype === 'status_proactive' ? message.id : undefined)
  const summary =
    companion && message.content_type === 'companion_reply' ? companionMediaSummary(message.bubbles) : null
  const lastVisibleBubble =
    message.content_type === 'companion_reply'
      ? message.bubbles.findLastIndex(
          (bubble, index) =>
            !companion ||
            (bubble.type !== 'image' && bubble.type !== 'video') ||
            (bubble.status === 'ready' && !bubble.followup) ||
            summary?.index === index
        )
      : -1
  const unit = (part: QuoteTarget['part'], index: number, child: ReactElement) => (
    <QuoteUnit
      inboxPosition={part === 'bubble' && index === lastVisibleBubble ? readPosition : undefined}
      key={part + index}
      select={selectQuote}
      target={{ ...whole, part, index }}
    >
      {child}
    </QuoteUnit>
  )
  const textUnits = (value: string) =>
    companion && message.role === 'user' && !message.subtype
      ? value
          .split(/\r?\n(?:[ \t]*\r?\n)+/)
          .map(part => part.trim())
          .filter(Boolean)
          .map((part, index) => unit('text', index, <p>{part}</p>))
      : unit('message', 0, <p>{value}</p>)
  if (
    companion &&
    (message.subtype === 'compress_summary' || (message.role === 'assistant' && !!message.tool_calls && !content))
  ) {
    return <></>
  }
  if (companion && message.content_type === 'companion_reply' && lastVisibleBubble < 0) {
    return <></>
  }
  return (
    <div
      className={`message ${message.role}`}
      data-inbox-position={message.content_type === 'companion_reply' ? undefined : readPosition}
      data-quote-message={message.id}
    >
      <div className="bubble">
        {message.reply_to && (
          <QuoteStrip
            assistantName={assistantName}
            copy={quoteCopy.zh}
            onOpen={() => openQuote(message.reply_to!.target)}
            quote={message.reply_to}
            thumbnail={message.reply_to.image_url && <img alt="" src={message.reply_to.image_url} />}
          />
        )}
        {message.subtype === 'status_proactive' && message.timestamp > 0 && (
          <time className="message-time" dateTime={new Date(message.timestamp).toISOString()}>
            {timestamp(new Date(message.timestamp).toISOString())}
          </time>
        )}
        {message.content_type === 'companion_reply' ? (
          message.bubbles.map((bubble, index) => {
            if (
              companion &&
              (bubble.type === 'image' || bubble.type === 'video') &&
              (bubble.status !== 'ready' || bubble.followup)
            ) {
              return summary?.index === index
                ? unit(
                    'bubble',
                    index,
                    <span className="sa-quote-status" role="status">
                      {quoteCopy.zh[summary.state]}
                    </span>
                  )
                : null
            }
            return unit(
              'bubble',
              index,
              <Bubble
                bubble={bubble}
                key={index}
                refresh={refresh}
                voice={{
                  progressKey: `remote:${userId}:${device}:voice:${message.id}:${index}`,
                  regenerate: async () => {
                    const next = await api.invoke('sessions.retry_voice_bubble', {
                      path: { message_id: message.id, bubble_index: index }
                    })
                    onReplaceBubble(index, next)
                  }
                }}
              />
            )
          })
        ) : (
          <>
            {parts
              ? parts.map((part, index) =>
                  part.type === 'text'
                    ? index === firstText && combinedText && textUnits(combinedText)
                    : unit(
                        'attachment',
                        part.sourceIndex ?? index,
                        <div>
                          <Media refresh={refresh} type={part.type} url={part.url} />
                          {part.transcript && <p>{part.transcript}</p>}
                        </div>
                      )
                )
              : content && message.subtype !== 'status_media' && textUnits(content)}
            {message.media?.map((media, index) =>
              unit('attachment', index, <Media refresh={refresh} type={media.type} url={media.url} />)
            )}
          </>
        )}
        {!companion && message.reasoning ? (
          <details className="reasoning">
            <summary>思考过程</summary>
            {message.reasoning}
          </details>
        ) : null}
        {replace ? (
          <button className="subtle" disabled={replaceDisabled} onClick={replace} type="button">
            {replacing ? '正在换一个回答…' : '换一个回答'}
          </button>
        ) : null}
      </div>
    </div>
  )
}

export function Bubble({
  bubble,
  refresh,
  voice
}: {
  bubble: CompanionBubble
  refresh: () => void
  /** 已持久化消息里的语音气泡：携带播放进度键与重新生成入口。 */
  voice?: { progressKey: string; regenerate: () => Promise<void> }
}): ReactElement {
  const { run, busy, error } = useTask()
  const audioRef = useRef<HTMLAudioElement>(null)
  const savedSecond = useRef(-1)

  if (bubble.type === 'text') {
    return <p>{bubble.text}</p>
  }

  if (bubble.type === 'link') {
    return <TopicLink bubble={bubble} key={bubble.topic_id} />
  }

  if (bubble.type === 'voice') {
    const audio = bubble.audio

    return (
      <div className="voice-bubble">
        <p>{bubble.text}</p>
        {audio ? (
          <audio
            controls
            onEnded={() => {
              if (voice) {
                localStorage.setItem(voice.progressKey, String(audio.duration))
              }
            }}
            onError={refresh}
            onLoadedMetadata={() => {
              const saved = voice ? Number(localStorage.getItem(voice.progressKey)) : 0

              if (audioRef.current && Number.isFinite(saved) && saved < audioRef.current.duration) {
                audioRef.current.currentTime = saved
              }
            }}
            onPause={() => {
              if (audioRef.current && voice) {
                localStorage.setItem(voice.progressKey, String(audioRef.current.currentTime))
              }
            }}
            onPlay={event => {
              pauseMedia(event.currentTarget)
            }}
            onTimeUpdate={() => {
              const current = audioRef.current

              if (current && voice && Math.floor(current.currentTime) !== savedSecond.current) {
                savedSecond.current = Math.floor(current.currentTime)
                localStorage.setItem(voice.progressKey, String(current.currentTime))
              }
            }}
            preload="none"
            ref={audioRef}
            src={audio.url}
          />
        ) : voice ? (
          <button className="subtle" disabled={busy} onClick={() => run(voice.regenerate)} type="button">
            重新生成语音
          </button>
        ) : (
          <span className="muted">语音暂不可用</span>
        )}
        {error ? <Notice>{error}</Notice> : null}
      </div>
    )
  }

  const mediaError = bubble.error_code === 'submission_unconfirmed' ? quoteCopy.zh.submissionUnconfirmed : bubble.error
  return bubble.status === 'ready' && bubble.url ? (
    <Media refresh={refresh} type={bubble.type} url={bubble.url} />
  ) : (
    <div className="media-pending">
      <span>
        {bubble.type === 'video' ? '视频' : '图片'} ·{' '}
        {bubble.video_queue
          ? videoQueueText(bubble.video_queue)
          : bubble.status === 'pending'
            ? '正在制作'
            : bubble.status === 'result_unknown'
              ? '正在核对原任务'
              : mediaError || '本次制作未完成'}
      </span>
    </div>
  )
}
