import './realtime-call.css'

import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

import type { ApiOperations } from './api.generated'
import type { CallLevels } from './realtime-audio'
import type { CallPart, RealtimeCallSnapshot } from './realtime-call'
import { compareResourceIds, isResourceId } from './resource-id'
import { isCount } from './validation'

export type CallRecordPage = ApiOperations['sessions.get_call']['response']

export const callCopy = {
  zh: {
    call: '通话',
    back: '返回聊天',
    history: '通话记录',
    loading: '正在读取通话记录…',
    historyLoadFailed: '无法读取通话记录',
    retry: '重试',
    more: '查看更多',
    empty: '这次通话没有留下发言',
    user: '你',
    companion: '伙伴',
    mute: '静音',
    unmute: '取消静音',
    captions: '字幕',
    hangup: '挂断',
    cancel: '取消拨号',
    connecting: '正在连接…',
    ringing: '等待接听…',
    unanswered: '未接听',
    listening: '正在倾听',
    thinking: '正在思考',
    speaking: '正在讲话',
    muted: '麦克风已静音',
    ending: '正在结束…',
    error: '通话已中断',
    image: { ready: '图片已生成', pending: '图片制作中', failed: '图片生成失败', result_unknown: '图片生成结果待确认' },
    video: { ready: '视频已生成', pending: '视频制作中', failed: '视频生成失败', result_unknown: '视频生成结果待确认' }
  },
  en: {
    call: 'Call',
    back: 'Back to chat',
    history: 'Call transcript',
    loading: 'Loading transcript…',
    historyLoadFailed: 'Could not load the call transcript',
    retry: 'Retry',
    more: 'Load more',
    empty: 'No speech was recorded in this call',
    user: 'You',
    companion: 'Companion',
    mute: 'Mute',
    unmute: 'Unmute',
    captions: 'Captions',
    hangup: 'Hang up',
    cancel: 'Cancel call',
    connecting: 'Connecting…',
    ringing: 'Ringing…',
    unanswered: 'Unanswered',
    listening: 'Listening',
    thinking: 'Thinking',
    speaking: 'Speaking',
    muted: 'Microphone muted',
    ending: 'Ending…',
    error: 'Call interrupted',
    image: {
      ready: 'Image ready',
      pending: 'Creating image…',
      failed: 'Image generation failed',
      result_unknown: 'Image status unknown'
    },
    video: {
      ready: 'Video ready',
      pending: 'Creating video…',
      failed: 'Video generation failed',
      result_unknown: 'Video status unknown'
    }
  }
}

type Copy = typeof callCopy.zh

export function formatCallDuration(milliseconds: number): string {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) {
    return '—'
  }
  const seconds = Math.floor(milliseconds / 1000)
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor(seconds / 60) % 60
  const tail = [minutes, seconds % 60].map(value => String(value).padStart(2, '0')).join(':')
  return hours ? `${hours}:${tail}` : tail
}

export function useCallView(scope: string | null, stopped: boolean) {
  const [view, setView] = useState<{
    scope: string | null
    recordId?: string
  } | null>(null)
  const trigger = useRef<HTMLElement | null>(null)
  const isOpen = scope !== null && view !== null && view.scope === scope
  const recordId = isOpen ? view.recordId : undefined

  const open = useCallback(
    (element: HTMLElement, id?: string): void => {
      if (scope === null) {
        return
      }
      trigger.current = element
      setView({ scope, recordId: id })
    },
    [scope]
  )

  const close = useCallback((): void => {
    setView(null)
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }))
  }, [])

  useEffect(() => {
    if (view && (view.scope !== scope || (view.recordId === undefined && stopped))) {
      close()
    }
  }, [close, scope, stopped, view])

  return { isOpen, recordId, open, close }
}

const BAR_HEIGHTS = [0.28, 0.43, 0.57, 0.82, 1, 0.73, 0.93, 0.66, 0.48, 0.34, 0.22]

function CallWave({ levels, enabled }: { levels: () => CallLevels; enabled: boolean }) {
  const wave = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const node = wave.current
    if (!enabled || !node) {
      return
    }

    let previous = 0
    const timer = setInterval(() => {
      const { microphone, playback } = levels()
      const source = microphone >= 0.018 ? 'mic' : 'output'
      const target = Math.min(1, Math.max(0, (source === 'mic' ? microphone : playback) - 0.008) * 7)
      previous = Math.max(target, previous * 0.65)
      node.dataset.source = source
      node.style.setProperty('--call-level', String(0.12 + previous * 0.88))
    }, 50)
    return () => {
      clearInterval(timer)
      node.style.removeProperty('--call-level')
    }
  }, [enabled, levels])

  return (
    <div aria-hidden="true" className="sa-call-wave" ref={wave}>
      {BAR_HEIGHTS.map((height, index) => (
        <span key={index} style={{ height: `${height * 100}%` }} />
      ))}
    </div>
  )
}

function callCaption({ bubble }: CallPart, name: string, copy: Copy) {
  if (bubble.type === 'link') {
    return bubble.title
  }
  if (bubble.type === 'text' || bubble.type === 'voice') {
    return (
      <>
        <strong>{name || copy.companion} </strong>
        {bubble.text}
      </>
    )
  }
  const status = bubble.error_code === 'submission_unconfirmed' ? 'result_unknown' : bubble.status
  return copy[bubble.type][status]
}

export function LiveCallPage({
  avatar,
  name,
  copy,
  snapshot,
  levels,
  mute,
  hangup,
  close,
  acknowledge,
  icons
}: {
  avatar: ReactNode
  name: string
  copy: Copy
  snapshot: RealtimeCallSnapshot
  levels: () => CallLevels
  mute: () => void
  hangup: () => void
  close: () => void
  acknowledge: (part: CallPart) => void
  icons: {
    mic: ReactNode
    muted: ReactNode
    captions: ReactNode
    hangup: ReactNode
  }
}) {
  const [captions, setCaptions] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const heading = useRef<HTMLHeadingElement>(null)
  const captionArea = useRef<HTMLDivElement>(null)
  const forcedCaption = useRef<HTMLParagraphElement>(null)
  const { connectedAt, state, muted, part, error } = snapshot
  const failed = state === 'error'
  const ending = state === 'ending'

  useEffect(() => heading.current?.focus(), [])
  useEffect(() => {
    if (connectedAt === null || failed || ending) {
      return
    }
    const update = () => setElapsed(performance.now() - connectedAt)
    update()
    const timer = setInterval(update, 1000)
    return () => clearInterval(timer)
  }, [connectedAt, failed, ending])

  useLayoutEffect(() => {
    const area = captionArea.current
    if (!area) {
      return
    }
    const required = forcedCaption.current
    // 强制字幕优先露出首行，连续转写则跟随最新一行。
    area.scrollTop = required ? required.offsetTop - 8 : area.scrollHeight
  }, [captions, part, snapshot.assistant, snapshot.transcript])

  useEffect(() => {
    if (!part || failed || ending) {
      return
    }
    let frame = 0
    let retry: ReturnType<typeof setTimeout> | undefined
    // 盖住的窗口和被长转写挤出可视区域的字幕均不能确认送达。
    const check = () => {
      const line = forcedCaption.current
      const area = captionArea.current
      if (!line || !area) {
        return
      }
      const clip = area.getBoundingClientRect()
      const rect = line.getBoundingClientRect()
      if (
        !document.hidden &&
        line.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
        Math.min(innerHeight, clip.bottom, rect.bottom) > Math.max(0, clip.top, rect.top) &&
        Math.min(innerWidth, clip.right, rect.right) > Math.max(0, clip.left, rect.left)
      ) {
        acknowledge(part)
      } else {
        retry = setTimeout(() => {
          frame = requestAnimationFrame(check)
        }, 120)
      }
    }
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(check)
    })
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(retry)
    }
  }, [part, failed, ending, acknowledge])

  const status = state === 'idle' || state === 'stopped' ? copy.connecting : copy[state]

  return (
    <section aria-label={copy.call} className="sa-call-page sa-call-live">
      <div className="sa-call-portrait">
        {avatar}
        {!failed && !ending && (part || captions) && (
          <div className="sa-call-captions" ref={captionArea}>
            {captions && snapshot.transcript && (
              <p>
                <strong>{copy.user}</strong> {snapshot.transcript}
              </p>
            )}
            {part ? (
              <p ref={forcedCaption} role="status">
                {callCaption(part, name, copy)}
              </p>
            ) : (
              captions &&
              snapshot.assistant && (
                <p>
                  <strong>{name || copy.companion}</strong> {snapshot.assistant}
                </p>
              )
            )}
          </div>
        )}
      </div>
      <div className="sa-call-console">
        <div className="sa-call-identity">
          <h2 ref={heading} tabIndex={-1} title={name || copy.companion}>
            {name || copy.companion}
          </h2>
          <p className="sa-call-state" role="status">
            {status}
            {muted && !failed && !ending ? ` · ${copy.muted}` : ''}
          </p>
          {connectedAt !== null && <time>{formatCallDuration(elapsed)}</time>}
        </div>
        <CallWave enabled={connectedAt !== null && !ending && !failed} levels={levels} />
        {error && (
          <p className="sa-call-error" role={failed ? 'alert' : 'status'}>
            {error}
          </p>
        )}
      </div>
      <footer className="sa-call-controls">
        {failed || state === 'unanswered' ? (
          <button onClick={close} type="button">
            {copy.back}
          </button>
        ) : (
          <>
            <button
              aria-label={muted ? copy.unmute : copy.mute}
              aria-pressed={muted}
              disabled={connectedAt === null || ending}
              onClick={mute}
              title={muted ? copy.unmute : copy.mute}
              type="button"
            >
              {muted ? icons.muted : icons.mic}
              <span>{muted ? copy.unmute : copy.mute}</span>
            </button>
            <button
              aria-label={copy.captions}
              aria-pressed={captions}
              disabled={ending}
              onClick={() => setCaptions(!captions)}
              title={copy.captions}
              type="button"
            >
              {icons.captions}
              <span>{copy.captions}</span>
            </button>
            <button
              aria-label={connectedAt === null ? copy.cancel : copy.hangup}
              className="sa-call-hangup"
              disabled={ending}
              onClick={hangup}
              title={connectedAt === null ? copy.cancel : copy.hangup}
              type="button"
            >
              {icons.hangup}
              <span>{connectedAt === null ? copy.cancel : copy.hangup}</span>
            </button>
          </>
        )}
      </footer>
    </section>
  )
}

function validCallPage(result: CallRecordPage, previous: CallRecordPage | null) {
  if (
    !result ||
    !isCount(result.duration_ms) ||
    typeof result.started_at !== 'string' ||
    typeof result.ended_at !== 'string' ||
    !(Date.parse(result.ended_at) >= Date.parse(result.started_at)) ||
    !Array.isArray(result.utterances) ||
    !result.utterances.every(
      line => (line?.role === 'user' || line?.role === 'assistant') && typeof line.text === 'string'
    )
  ) {
    return false
  }
  if (
    previous &&
    (previous.started_at !== result.started_at ||
      previous.ended_at !== result.ended_at ||
      previous.duration_ms !== result.duration_ms)
  ) {
    return false
  }
  const next = result.next_cursor
  return (
    next === null ||
    (isResourceId(next) && (!previous?.next_cursor || compareResourceIds(next, previous.next_cursor) > 0))
  )
}

export function CallTranscriptPage({
  copy,
  name,
  load,
  close
}: {
  copy: Copy
  name: string
  load: (afterId: string | null, signal: AbortSignal) => Promise<CallRecordPage>
  close: () => void
}) {
  const [{ page, state }, setView] = useState<{ page: CallRecordPage | null; state: 'loading' | 'ready' | 'error' }>({
    page: null,
    state: 'loading'
  })
  const back = useRef<HTMLButtonElement>(null)
  const latestLoad = useRef(load)
  latestLoad.current = load

  useEffect(() => back.current?.focus(), [])
  useEffect(() => {
    if (state !== 'loading') {
      return
    }
    const controller = new AbortController()
    const read = async () => {
      try {
        const result = await latestLoad.current(page?.next_cursor ?? null, controller.signal)
        if (controller.signal.aborted) {
          return
        }
        if (!validCallPage(result, page)) {
          throw new Error('Invalid call record page')
        }
        setView({
          state: 'ready',
          page: page ? { ...result, utterances: page.utterances.concat(result.utterances) } : result
        })
      } catch {
        if (!controller.signal.aborted) {
          setView({ state: 'error', page })
        }
      }
    }
    void read()
    return () => controller.abort()
  }, [page, state])

  return (
    <section aria-label={copy.history} className="sa-call-page sa-call-transcript">
      <header>
        <button onClick={close} ref={back} type="button">
          {copy.back}
        </button>
        <h2>{copy.history}</h2>
        {page && (
          <p>
            <time dateTime={page.started_at}>{new Date(page.started_at).toLocaleString()}</time>
            {' · '}
            {formatCallDuration(page.duration_ms)}
          </p>
        )}
      </header>
      <div className="sa-call-transcript-lines">
        {page?.utterances.map((line, index) => (
          <p key={index}>
            <strong>{line.role === 'user' ? copy.user : name || copy.companion}</strong>
            {line.text}
          </p>
        ))}
        {page && !page.utterances.length && !page.next_cursor && <p>{copy.empty}</p>}
        {state === 'loading' && <p role="status">{copy.loading}</p>}
        {state === 'error' && <p role="alert">{copy.historyLoadFailed}</p>}
        {state !== 'loading' && (state === 'error' || page?.next_cursor) && (
          <button onClick={() => setView({ page, state: 'loading' })} type="button">
            {state === 'error' ? copy.retry : copy.more}
          </button>
        )}
      </div>
    </section>
  )
}
