import {
  IconArrowLeft,
  IconBadgeCc,
  IconMicrophone,
  IconMicrophoneOff,
  IconPhoneCall,
  IconPhoneOff,
  IconPhoto,
  IconPlus,
  IconSend,
  IconSquare,
  IconX
} from '@tabler/icons-react'
import type { ReactElement } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'

import type { ApiResponse } from '../shared/api'
import { EVENT_POLICIES } from '../shared/api.generated'
import { readStoredQuote } from '../shared/chat-quote-data'
import { companionMediaSummary, focusQuote, LoadingQuote, quoteCopy, QuoteStrip } from '../shared/chat-quotes'
import {
  focusMediaDelivery,
  type InboxEntry,
  isNewMessage,
  type MediaDeliveryPosition,
  observeProactiveMessages,
  readMediaDelivery
} from '../shared/companion-inbox'
import { eventsAfterSnapshot } from '../shared/gateway'
import { isRecord } from '../shared/is-record'
import { mergePagedRows } from '../shared/paged-rows'
import type { MessageQuote, QuoteTarget } from '../shared/protocol'
import { callCopy, CallTranscriptPage, formatCallDuration, LiveCallPage, useCallView } from '../shared/realtime-call-ui'
import { newRequestId } from '../shared/request-id'
import { compareResourceIds, isResourceId, isResourceIdAtLeast } from '../shared/resource-id'
import { createTurnCancellation, type TurnReference } from '../shared/turn-cancellation'

import type { GatewayEvent, RemoteApi, RemoteGateway } from './api'
import { ApiError, errorText } from './api'
import { readImage } from './browser'
import {
  activeReplyIsPersisted,
  advanceTurn,
  commandHistory,
  mergeMessages,
  type PendingPrompt,
  readPendingPrompt,
  readTurnReceipt
} from './chat-state'
import { Bubble, Message } from './ChatMessage'
import { QuoteUnit } from './QuoteUnit'
import { useRemoteRealtimeCall } from './realtime-call-service'
import { useAlive, useTask } from './tasks'
import { TopicFeedbackProvider } from './TopicLink'
import type { ActiveTurn, ChatAttachment, SessionInfo, SessionMessage, SystemPresetSummary } from './types'
import { Empty, FileInput, ListSkeleton, Media, Notice, PageHeader, pauseMedia, timestamp } from './ui'
import { useVoiceRecording } from './use-voice-recording'

function turnFailure(diagnostic?: string | null): string {
  return diagnostic || quoteCopy.zh.replyInterrupted
}

export function Chat({
  api,
  gateway,
  connected,
  refresh,
  userId,
  device,
  inbox,
  unreadSessions,
  onNoteRead,
  onMissingDelivery
}: {
  api: RemoteApi
  gateway: RemoteGateway
  connected: boolean
  refresh: number
  userId: string
  device: string
  inbox: readonly InboxEntry[]
  unreadSessions: ReadonlySet<string>
  onNoteRead: (sessionId: string, messageId: string) => void
  onMissingDelivery: (sessionId: string, messageId: string, position: string) => void
}): ReactElement {
  const alive = useAlive()
  const { run, runLatest, busy, error } = useTask()
  const { run: readList, runLatest: refreshList, busy: listBusy, error: listError } = useTask()
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [sessionNextCursor, setSessionNextCursor] = useState<string | null>(null)
  const sessionListRevision = useRef(0)

  const [seenAt, setSeenAt] = useState<Record<string, number>>(() => {
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(`remote:${userId}:${device}:read`) ?? '{}')

      return isRecord(stored)
        ? Object.fromEntries(
            Object.entries(stored).filter((entry): entry is [string, number] => typeof entry[1] === 'number')
          )
        : {}
    } catch {
      return {}
    }
  })

  const [presets, setPresets] = useState<SystemPresetSummary[]>([])
  const [preset, setPreset] = useState('companion')
  const [showCreate, setShowCreate] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [mainId, setMainId] = useState('')
  const metadataLoaded = useRef(false)
  const historyRevisions = useRef(new Map<string, number>())
  const listRefreshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [messages, setMessages] = useState<SessionMessage[]>([])
  const [turn, setTurn] = useState<ActiveTurn | null>(null)
  const [stoppingId, setStoppingId] = useState<string | null>(null)
  const turnRef = useRef(turn)
  turnRef.current = turn
  const [sessionInfo, setSessionInfo] = useState<ApiResponse<'sessions.snapshot'>['info'] | null>(null)
  const readOnly = sessionInfo?.is_automation === true
  const [hasMore, setHasMore] = useState(false)
  const olderCursor = useRef<string | null | undefined>(undefined)
  const lastSnapshotMessageId = useRef<string | undefined>(undefined)
  const [draft, setDraft] = useState('')
  const [quote, setQuote] = useState<MessageQuote | null>(null)
  const quoteSelection = useRef<QuoteTarget | null>(null)
  const [loadingQuote, setLoadingQuote] = useState(false)
  const [attachments, setAttachments] = useState<ChatAttachment[]>([])
  const attachmentsRef = useRef(attachments)
  attachmentsRef.current = attachments
  const [failure, setFailure] = useState('')
  const [retryMessage, setRetryMessage] = useState<string | null>(null)
  const { recording, transcribing, recordingUnavailable, recordVoice, releaseRecording } = useVoiceRecording(
    api,
    selected,
    url => setAttachments(previous => [...previous, { type: 'audio', url }]),
    setFailure
  )
  const companion = sessionInfo?.system_preset_id === 'companion'
  const callEligible = connected && sessionInfo?.system_preset_id === 'companion' && !readOnly
  const realtimeCall = useRemoteRealtimeCall({
    api,
    sessionId: selected,
    eligible: callEligible
  })
  const callView = useCallView(selected, realtimeCall.snapshot.state === 'stopped')
  const recordId = callView.recordId
  const [callIdentity, setCallIdentity] = useState({ name: '', avatar: '' })
  const liveOpen = callView.isOpen && !recordId
  const visibleTurn = turn && !turn.replace_reply_message_id && !activeReplyIsPersisted(turn, messages) ? turn : null
  const liveBubbles = visibleTurn?.bubbles
  const liveSummary = companion && liveBubbles ? companionMediaSummary(liveBubbles, Boolean(visibleTurn?.text)) : null
  const topicIds = useMemo(
    () =>
      [
        ...messages.flatMap(message => (message.content_type === 'companion_reply' ? message.bubbles : [])),
        ...(liveBubbles ?? [])
      ].flatMap(bubble => (bubble?.type === 'link' ? [bubble.topic_id] : [])),
    [messages, liveBubbles]
  )

  useEffect(() => {
    if (!callView.isOpen) {
      return
    }
    const controller = new AbortController()
    void Promise.allSettled([
      api.invoke('companion.get_persona', {}, { signal: controller.signal }),
      api.invoke('companion.get_avatar', {}, { signal: controller.signal })
    ]).then(([persona, avatar]) => {
      if (!controller.signal.aborted) {
        const definition = persona.status === 'fulfilled' ? persona.value.definition_json : null
        setCallIdentity({
          name: isRecord(definition) && typeof definition.name === 'string' ? definition.name : '',
          avatar: avatar.status === 'fulfilled' ? avatar.value.asset_url : ''
        })
      }
    })
    return () => controller.abort()
  }, [api, callView.isOpen])

  const selectedRef = useRef(selected)
  selectedRef.current = selected
  const navigation = useRef(0)
  const hydration = useRef<{
    sessionId: string
    events: GatewayEvent[]
  } | null>(null)
  const applyEvent = useRef<(event: GatewayEvent) => void>(() => {})
  const listRef = useRef<HTMLDivElement>(null)
  const loadDelivery = useCallback(
    async (entry: MediaDeliveryPosition, reveal = false) => {
      const { session_id, message_id, inbox_position } = entry
      const revision = () => (alive() && selectedRef.current === session_id ? navigation.current : undefined)
      try {
        const message = await readMediaDelivery(
          inbox_position,
          () => api.invoke('sessions.get_session_message', { path: { session_id, message_id } }),
          revision
        )
        if (revision() === undefined) {
          return
        }
        if (!message) {
          onMissingDelivery(session_id, message_id, inbox_position)
          return
        }
        const merge = () => setMessages(previous => mergeMessages(previous, [message]))
        if (reveal) {
          flushSync(merge)
          focusMediaDelivery(listRef.current, message_id, inbox_position)
        } else {
          merge()
        }
      } catch (error) {
        if (revision() !== undefined) {
          setFailure(errorText(error))
        }
      }
    },
    [alive, api, onMissingDelivery]
  )
  const unread =
    selected && unreadSessions.has(selected)
      ? inbox.find(note => note.session_id === selected && isNewMessage(note.inbox_position, note.message_id))
      : undefined
  const loadedDelivery =
    unread &&
    isResourceIdAtLeast(messages.find(item => item.id === unread.message_id)?.inbox_position, unread.inbox_position)
  useEffect(() => {
    if (sessionInfo && unread && !loadedDelivery) {
      void loadDelivery(unread)
    }
  }, [sessionInfo, unread, loadedDelivery, loadDelivery])
  useEffect(() => {
    const root = listRef.current
    if (!root || !selected || callView.isOpen) {
      return
    }
    return observeProactiveMessages(root, id => onNoteRead(selected, id))
  }, [selected, messages, callView.isOpen, onNoteRead])
  const fileRef = useRef<HTMLInputElement>(null)
  const pending = useRef<PendingPrompt | null>(null)
  const settledRequests = useRef(new Set<string>())
  const finishCancellation = useRef<
    (receipt: ApiResponse<'sessions.get_turn'> | null, turn: TurnReference, error?: unknown) => Promise<void>
  >(async () => {})
  const cancellations = useMemo(
    () =>
      createTurnCancellation({
        isCurrent: alive,
        read: (turn, signal) => readTurnReceipt(api, turn, { signal, timeoutMs: 15_000 }),
        cancel: (turn, signal) =>
          api.invoke(
            'sessions.cancel_turn',
            {
              path: { session_id: turn.sessionId, request_id: turn.requestId }
            },
            { signal, timeoutMs: 15_000 }
          ),
        onSettled: (receipt, turn) => finishCancellation.current(receipt, turn),
        onRejected: (error, turn) => finishCancellation.current(null, turn, error),
        onError: (error, turn) => {
          if (alive() && selectedRef.current === turn.sessionId) {
            setFailure(errorText(error))
          }
        }
      }),
    [api, alive]
  )
  useEffect(() => () => cancellations.close(), [cancellations])
  const draftKey = useCallback((id: string) => `remote:${userId}:${device}:draft:${id}`, [userId, device])
  const quoteKey = useCallback((id: string) => `remote:${userId}:${device}:quote:${id}`, [userId, device])
  const promptKey = useCallback((id: string) => `remote:${userId}:${device}:submission:${id}`, [userId, device])
  const cancellationKey = useCallback((id: string) => `remote:${userId}:${device}:cancellation:${id}`, [userId, device])

  const confirmPrompt = useCallback(
    (id: string, request: PendingPrompt) => {
      const stored = readPendingPrompt(promptKey(id))
      if (stored && stored.id !== request.id) {
        return
      }
      sessionStorage.removeItem(promptKey(id))
      const savedQuote = readStoredQuote(sessionStorage.getItem(quoteKey(id)))
      const consumesQuote =
        !request.replace &&
        !request.retry &&
        JSON.stringify(savedQuote?.target) === JSON.stringify(request.quote?.target)
      if (consumesQuote) {
        sessionStorage.removeItem(quoteKey(id))
      }
      if (!request.replace && sessionStorage.getItem(draftKey(id))?.trim() === request.text) {
        sessionStorage.removeItem(draftKey(id))
      }
      if (!alive() || selectedRef.current !== id || pending.current?.id !== request.id) {
        return
      }
      pending.current = null
      if (consumesQuote) {
        setQuote(null)
      }
      if (!request.replace) {
        setDraft(value => (value.trim() === request.text ? '' : value))
        setAttachments(value =>
          value.length === request.attachments.length &&
          value.every(
            (attachment, index) =>
              attachment.type === request.attachments[index].type && attachment.url === request.attachments[index].url
          )
            ? []
            : value
        )
      }
    },
    [alive, draftKey, promptKey, quoteKey]
  )

  const loadSessions = useCallback(
    async (cursor: string | null = null) => {
      const revision = ++sessionListRevision.current
      const result = await api.invoke('sessions.list_sessions', { query: { limit: 100, cursor } })

      if (alive() && revision === sessionListRevision.current) {
        setSessions(previous => (cursor ? mergePagedRows(previous, result.sessions) : result.sessions))
        setSessionNextCursor(result.next_cursor)
      }
    },
    [api, alive]
  )

  const loadListHead = useCallback(async () => {
    await loadSessions()

    if (!metadataLoaded.current) {
      const [main, catalog] = await Promise.all([
        api.invoke('sessions.get_main_session'),
        api.invoke('resource_catalog.get_presets')
      ])

      if (alive()) {
        setMainId(main.session_id)
        setPresets(catalog.presets)
        metadataLoaded.current = true
      }
    }
  }, [alive, api, loadSessions])

  const scheduleListRefresh = useCallback(() => {
    if (listRefreshTimer.current === undefined) {
      listRefreshTimer.current = setTimeout(() => {
        listRefreshTimer.current = undefined
        void refreshList(loadListHead)
      }, 200)
    }
  }, [loadListHead, refreshList])

  const resume = useCallback(
    async (id: string) => {
      if (!alive() || selectedRef.current !== id) {
        return
      }

      const revision = ++navigation.current
      const current = (): boolean => alive() && revision === navigation.current && selectedRef.current === id
      const buffered = {
        sessionId: id,
        events: [] as GatewayEvent[]
      }
      hydration.current = buffered

      try {
        const result = await gateway.snapshot(id)

        if (!current()) {
          return
        }

        setSessionInfo(result.info)
        const incoming = mergeMessages(result.messages, result.active_turn?.messages ?? [])
        const firstId = result.messages[0]?.id
        // 快照已覆盖的全量替换仍使旧分页失效，不能重放它的旧正文。
        const historyReplaced =
          result.history_revision !== (historyRevisions.current.get(id) ?? 0) ||
          buffered.events.some(
            event =>
              event.stream_id === result.stream_id &&
              event.seq !== undefined &&
              event.seq <= (result.current_seq ?? 0) &&
              (event.type === 'message.replaced' || commandHistory(event) !== null)
          )
        historyRevisions.current.set(id, result.history_revision)
        if (
          historyReplaced ||
          !result.truncated ||
          !result.messages.some(message => message.id === lastSnapshotMessageId.current)
        ) {
          olderCursor.current = result.next_cursor
        }
        lastSnapshotMessageId.current = result.messages.at(-1)?.id
        setHasMore(Boolean(olderCursor.current))
        setMessages(previous =>
          result.truncated && !historyReplaced
            ? mergeMessages(
                previous.filter(message => firstId !== undefined && compareResourceIds(message.id, firstId) < 0),
                incoming
              )
            : incoming
        )
        setTurn(
          result.active_turn && !settledRequests.current.has(result.active_turn.request_id) ? result.active_turn : null
        )
        const receipt = result.last_submission

        if (!result.active_turn && receipt && (receipt.status === 'failed' || receipt.status === 'interrupted')) {
          setFailure(turnFailure(receipt.error))
          setRetryMessage(receipt.retry_message_id)
        }

        const prior = readPendingPrompt(promptKey(id))
        let confirmed = receipt?.request_id === prior?.id || result.active_turn?.request_id === prior?.id
        if (prior && !confirmed) {
          const known = await readTurnReceipt(api, { sessionId: id, requestId: prior.id })
          confirmed = known !== null
          if (!current()) {
            return
          }
          if (known && (known.status === 'failed' || known.status === 'interrupted')) {
            setFailure(turnFailure(known.error))
          }
          if (known) {
            cancellations.observe({ sessionId: id, requestId: known.request_id }, known)
          }
        }

        if (prior && confirmed) {
          confirmPrompt(id, prior)
        }
        const stopId = sessionStorage.getItem(cancellationKey(id))
        setStoppingId(stopId)
        if (stopId) {
          void cancellations.request({ sessionId: id, requestId: stopId })
        }
        if (document.visibilityState === 'visible') {
          setSeenAt(previous => {
            if (result.last_active <= (previous[id] ?? 0)) {
              return previous
            }
            const next = { ...previous, [id]: result.last_active }
            try {
              localStorage.setItem(`remote:${userId}:${device}:read`, JSON.stringify(next))
            } catch {
              // 会话已读位置仍保留在本次页面内存中。
            }

            return next
          })
        }
        hydration.current = null
        eventsAfterSnapshot(buffered.events, result).forEach(event => applyEvent.current(event))
      } finally {
        if (hydration.current === buffered) {
          hydration.current = null

          if (current()) {
            buffered.events.forEach(event => applyEvent.current(event))
          }
        }
      }
    },
    [alive, api, cancellationKey, cancellations, confirmPrompt, gateway, promptKey, userId, device]
  )

  const rememberSettled = (id: string) => {
    const seen = settledRequests.current
    seen.add(id)
    if (seen.size > 500) {
      const oldest = seen.values().next()
      if (!oldest.done) {
        seen.delete(oldest.value)
      }
    }
  }

  finishCancellation.current = async (receipt, turn, error) => {
    setStoppingId(current => (current === turn.requestId ? null : current))
    rememberSettled(turn.requestId)
    if (sessionStorage.getItem(cancellationKey(turn.sessionId)) === turn.requestId) {
      sessionStorage.removeItem(cancellationKey(turn.sessionId))
    }
    if (!alive()) {
      return
    }
    if (pending.current?.id === turn.requestId) {
      pending.current = null
      sessionStorage.removeItem(promptKey(turn.sessionId))
    }
    if (selectedRef.current === turn.sessionId) {
      if (turnRef.current?.request_id && turnRef.current.request_id !== turn.requestId) {
        return
      }
      setTurn(current => (current?.request_id === turn.requestId ? null : current))
      if (error) {
        setFailure(errorText(error))
      } else {
        setFailure(receipt?.status === 'failed' || receipt?.status === 'interrupted' ? turnFailure(receipt.error) : '')
      }
      await resume(turn.sessionId)
    }
  }

  useEffect(() => {
    void refreshList(loadListHead)
  }, [refresh, refreshList, loadListHead])

  useEffect(() => {
    const id = selectedRef.current
    if (id) {
      void runLatest(() => resume(id))
    }
  }, [refresh, resume, runLatest])

  applyEvent.current = event => {
    const sessionId = event.session_id

    if (sessionId !== selectedRef.current) {
      return
    }
    if (event.type === 'session.call_recorded' && sessionId) {
      void runLatest(() => resume(sessionId))

      return
    }
    if (
      event.type !== 'session.snapshot' &&
      EVENT_POLICIES[event.type].baseline &&
      'request_id' in event.payload &&
      typeof event.payload.request_id === 'string' &&
      settledRequests.current.has(event.payload.request_id)
    ) {
      return
    }

    setTurn(previous => advanceTurn(previous, event))

    if (event.type === 'message.media') {
      const { message_id, bubble_index, bubble } = event.payload
      setMessages(previous =>
        previous.map(message => {
          if (message.id !== message_id || message.content_type !== 'companion_reply') {
            return message
          }
          const current = message.bubbles[bubble_index]
          if (
            (current?.type !== 'image' && current?.type !== 'video') ||
            current.media_id !== bubble.media_id ||
            current.media_revision >= bubble.media_revision
          ) {
            return message
          }
          const bubbles = [...message.bubbles]
          bubbles[bubble_index] = bubble
          return { ...message, bubbles }
        })
      )
    }
    const replacement = commandHistory(event)

    if (replacement !== null) {
      navigation.current++
      setMessages(replacement)
      olderCursor.current = null
      setHasMore(false)
      scheduleListRefresh()
    } else if (event.type === 'message.start') {
      setFailure('')
      setRetryMessage(null)
    } else if (event.type === 'message.media_delivery') {
      void loadDelivery(event.payload)
      scheduleListRefresh()
    } else if (event.type === 'message.persisted') {
      setMessages(previous => mergeMessages(previous, event.payload.messages))

      if (pending.current?.id === event.payload.request_id && selectedRef.current) {
        confirmPrompt(selectedRef.current, pending.current)
        setFailure('')
      }
    } else if (event.type === 'message.replaced') {
      navigation.current++
      const message = event.payload.message
      setMessages(previous =>
        mergeMessages(
          previous.filter(item => item.id !== event.payload.replaced_message_id),
          [message]
        )
      )
      pauseMedia()
      setFailure('')
      if (pending.current?.id === event.payload.request_id && selectedRef.current) {
        confirmPrompt(selectedRef.current, pending.current)
      }
      scheduleListRefresh()
    } else if (event.type === 'message.complete') {
      if (selectedRef.current) {
        if (pending.current?.id === event.payload.request_id) {
          confirmPrompt(selectedRef.current, pending.current)
        }
        const id = selectedRef.current
        void runLatest(() => resume(id))
      }

      scheduleListRefresh()
    } else if (event.type === 'session.state' && event.payload.running === false) {
      if (event.payload.request_id) {
        rememberSettled(event.payload.request_id)
      }
      if (
        event.payload.status === 'completed' &&
        isResourceId(event.payload.replace_reply_message_id) &&
        Array.isArray(event.payload.messages)
      ) {
        const reply = event.payload.messages.find(
          message => message.id === event.payload.result_message_id && message.role === 'assistant'
        )

        if (reply) {
          navigation.current++
          if (messages.some(message => message.id === event.payload.replace_reply_message_id)) {
            pauseMedia()
          }
          setMessages(previous =>
            mergeMessages(
              previous.filter(item => item.id !== event.payload.replace_reply_message_id),
              [reply]
            )
          )
        }
        if (pending.current?.id === event.payload.request_id && selectedRef.current) {
          confirmPrompt(selectedRef.current, pending.current)
        }
      }
      if (typeof event.payload.error === 'string') {
        setFailure(turnFailure(event.payload.error))
      }
    } else if (event.type === 'error') {
      setFailure(turnFailure(event.payload.message))
      setRetryMessage(event.payload.retry_message_id)
    } else if (
      event.type === 'message.media' ||
      event.type === 'video_gen.queue' ||
      event.type === 'message.voice' ||
      event.type === 'message.audio' ||
      event.type === 'message.edited' ||
      event.type === 'message.deleted'
    ) {
      if (selectedRef.current) {
        const id = selectedRef.current
        void runLatest(() => resume(id))
      }
    }
  }

  useEffect(() => {
    const remove = gateway.subscribeEvent(event => {
      if (hydration.current && event.session_id === hydration.current.sessionId) {
        hydration.current.events.push(event)
      } else {
        applyEvent.current(event)
      }

      if (event.type !== 'session.list_changed') {
        return
      }

      if (event.payload.deleted && event.payload.session_id === selectedRef.current) {
        navigation.current++
        selectedRef.current = null
        setSelected(null)
        releaseRecording()
      }

      scheduleListRefresh()
    })

    return () => {
      clearTimeout(listRefreshTimer.current)
      remove()
    }
  }, [gateway, releaseRecording, scheduleListRefresh])

  useEffect(() => {
    const list = listRef.current

    if (list && list.scrollHeight - list.scrollTop - list.clientHeight < 260) {
      list.scrollTop = list.scrollHeight
    }
  }, [messages, turn])

  const openSession = async (id: string) => {
    const prior = readPendingPrompt(promptKey(id))
    const draft = (prior?.replace ? undefined : prior?.text) ?? sessionStorage.getItem(draftKey(id)) ?? ''
    releaseRecording()
    selectedRef.current = id
    setSelected(id)
    setMessages([])
    olderCursor.current = undefined
    lastSnapshotMessageId.current = undefined
    setTurn(null)
    setSessionInfo(null)
    setHasMore(false)
    setStoppingId(null)
    setDraft(draft)
    quoteSelection.current = null
    setLoadingQuote(false)
    setQuote(prior?.quote ?? readStoredQuote(sessionStorage.getItem(quoteKey(id))))
    setAttachments(prior?.attachments ?? [])
    setFailure('')
    setRetryMessage(null)
    pending.current = prior
    await resume(id)
    requestAnimationFrame(() => {
      if (alive() && selectedRef.current === id && listRef.current) {
        listRef.current.scrollTop = listRef.current.scrollHeight
      }
    })
  }

  const clearQuote = () => {
    quoteSelection.current = null
    setLoadingQuote(false)
    setQuote(null)
    if (selectedRef.current) {
      sessionStorage.removeItem(quoteKey(selectedRef.current))
    }
  }

  const chooseQuote = async (target: QuoteTarget) => {
    const id = selectedRef.current
    if (!id || readOnly || pending.current) {
      return
    }
    const request = { ...target }
    quoteSelection.current = request
    setLoadingQuote(true)
    setQuote(null)
    try {
      sessionStorage.removeItem(quoteKey(id))
      const result = await api.invoke('sessions.quote_preview', {
        path: { session_id: id, message_id: target.message_id },
        query: { part: target.part, index: target.index }
      })
      if (!alive() || selectedRef.current !== id || request !== quoteSelection.current) {
        return
      }
      if (result.kind === 'unavailable') {
        throw new Error(quoteCopy.zh.unavailable)
      }
      sessionStorage.setItem(quoteKey(id), JSON.stringify(result))
      setQuote(result)
      listRef.current?.closest('.chat-page')?.querySelector('textarea')?.focus()
    } catch (error) {
      if (alive() && selectedRef.current === id && quoteSelection.current === request) {
        setFailure(errorText(error))
      }
    } finally {
      if (alive() && quoteSelection.current === request) {
        quoteSelection.current = null
        setLoadingQuote(false)
      }
    }
  }

  const openQuote = async (target: QuoteTarget) => {
    const id = selectedRef.current
    if (!id || focusQuote(listRef.current, target)) {
      return
    }
    const revision = navigation.current
    try {
      const page = await api.invoke('sessions.get_session_history', {
        path: { session_id: id },
        query: { around_id: target.message_id }
      })
      if (!alive() || selectedRef.current !== id || navigation.current !== revision) {
        return
      }
      flushSync(() => setMessages(previous => mergeMessages(page.messages, previous)))
      if (!focusQuote(listRef.current, target)) {
        setFailure(quoteCopy.zh.unavailable)
      }
    } catch (error) {
      if (selectedRef.current === id) {
        setFailure(errorText(error))
      }
    }
  }

  const submit = async (retry?: string, replace?: string) => {
    const id = selectedRef.current

    if (!id || id !== selected || !sessionInfo || readOnly || turn?.running || quoteSelection.current) {
      return
    }

    const awaitingReceipt = pending.current !== null
    const request = pending.current ?? {
      id: newRequestId(),
      text: replace ? '' : draft.trim(),
      attachments: replace ? [] : attachments,
      quote: replace || retry ? null : quote,
      retry,
      replace
    }

    if (!request.text && request.attachments.length === 0 && !request.retry && !request.replace) {
      return
    }

    if (request.attachments.reduce((sum, attachment) => sum + attachment.url.length, 0) > 10 * 1024 * 1024) {
      throw new Error('图片总大小过大，请减少图片或缩小后再发送')
    }

    try {
      sessionStorage.setItem(promptKey(id), JSON.stringify(request))
    } catch (failure) {
      throw new Error('无法保存待确认的发送记录，请减少图片大小或检查浏览器存储权限', { cause: failure })
    }
    pending.current = request
    if (request.replace) {
      pauseMedia()
    }
    setFailure('')

    try {
      const known = awaitingReceipt ? await readTurnReceipt(api, { sessionId: id, requestId: request.id }) : null
      if (awaitingReceipt && !known && cancellations.requested({ sessionId: id, requestId: request.id })) {
        return
      }
      const result =
        known ??
        (await api.invoke('sessions.submit_turn', {
          path: { session_id: id },
          body: {
            request_id: request.id,
            ...(request.replace
              ? { replace_reply_message_id: request.replace }
              : request.retry
                ? { retry_message_id: request.retry }
                : {
                    text: request.text,
                    ...(request.quote ? { reply_to: request.quote.target } : {}),
                    attachments: request.attachments.map(attachment => ({
                      type: attachment.type,
                      file_url: attachment.url
                    }))
                  })
          }
        }))

      cancellations.observe({ sessionId: id, requestId: request.id }, result)

      confirmPrompt(id, request)

      if (alive() && selectedRef.current === id) {
        if (result.status === 'failed' || result.status === 'interrupted') {
          setFailure(turnFailure(result.error))
        }

        await resume(id)
      }
    } catch (failure) {
      if (failure instanceof ApiError && failure.status !== null && failure.status >= 400 && failure.status < 500) {
        cancellations.rejected({ sessionId: id, requestId: request.id }, failure)
      }
      if (alive() && selectedRef.current === id && pending.current?.id === request.id) {
        if (
          failure instanceof ApiError &&
          (failure.code === 'quote_unavailable' ||
            (failure.code === 'turn_busy' &&
              isRecord(failure.business.details) &&
              failure.business.details.realtime_call === true))
        ) {
          pending.current = null
          sessionStorage.removeItem(promptKey(id))
          if (failure.code === 'quote_unavailable') {
            clearQuote()
          }
        }
        setFailure(errorText(failure))
      }
    }
  }

  if (!selected) {
    const mainSession = sessions.find(session => session.id === mainId)
    const archivedUnread = inbox.filter(note => note.archived && unreadSessions.has(note.session_id))
    const archivedIds = new Set(archivedUnread.map(note => note.session_id))
    const listed = [
      ...archivedUnread.map(note => ({
        id: note.session_id,
        title: note.title,
        preview: '已归档 · 伙伴留言',
        last_active: note.timestamp,
        unread: true
      })),
      ...sessions
        .filter(session => session.kind !== 'special' && !archivedIds.has(session.id))
        .map(session => ({
          ...session,
          unread:
            unreadSessions.has(session.id) ||
            (session.message_count > 0 && session.last_active > (seenAt[session.id] ?? 0))
        }))
    ]

    return (
      <div className="page">
        <PageHeader
          action={
            <button
              aria-label="新建会话"
              className="icon-button"
              onClick={() => setShowCreate(value => !value)}
              type="button"
            >
              <IconPlus />
            </button>
          }
          subtitle="无论在哪里，都能继续聊下去"
          title="聊天"
        />
        {(error || listError) && <Notice>{error || listError}</Notice>}
        {showCreate ? (
          <section className="card">
            <h3>新建对话</h3>
            <label className="field-label">
              想聊些什么？
              <select aria-label="选择对话类型" onChange={event => setPreset(event.target.value)} value={preset}>
                {presets.map(item => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            <button
              className="primary full"
              disabled={busy || !presets.some(item => item.id === preset)}
              onClick={() =>
                run(async () => {
                  const result = await api.invoke('sessions.create_session', {
                    body: { system_preset_id: preset }
                  })

                  await loadSessions()
                  setShowCreate(false)
                  await openSession(result.session_id)
                })
              }
              type="button"
            >
              开始新会话
            </button>
          </section>
        ) : null}
        {mainId ? (
          <section>
            <h2 className="section-label">系统对话</h2>
            <button
              className="companion-chat"
              disabled={busy}
              onClick={() => run(() => openSession(mainId))}
              type="button"
            >
              <span className="avatar">✦</span>
              {unreadSessions.has(mainId) && <i aria-label="未读" className="session-unread" />}
              <span>
                <strong>{mainSession?.title?.trim() || '我的伙伴'}</strong>
                <small>陪伴、灵感，还有日常的每一件小事</small>
              </span>
              <span className="chevron">›</span>
            </button>
          </section>
        ) : null}
        <h2 className="section-label">普通对话</h2>
        <div className="session-list">
          {listed.map(item => (
            <button
              className="session-row"
              disabled={busy}
              key={item.id}
              onClick={() => run(() => openSession(item.id))}
              type="button"
            >
              <span className="avatar small">{(item.title ?? '对话').slice(0, 1)}</span>
              <span className="session-copy">
                <strong>{item.title || '新的会话'}</strong>
                <small>{item.preview || '开始一段新的对话'}</small>
              </span>
              <time>{timestamp(new Date(item.last_active).toISOString())}</time>
              {item.unread && <i aria-label="未读" className="session-unread" />}
            </button>
          ))}
        </div>
        {sessionNextCursor !== null ? (
          <button
            className="load-more"
            disabled={busy || listBusy}
            onClick={() => readList(() => loadSessions(sessionNextCursor))}
            type="button"
          >
            更多会话
          </button>
        ) : null}
        {listed.length === 0 && (busy || listBusy) ? <ListSkeleton /> : null}
        {listed.length === 0 && !busy && !listBusy ? (
          <Empty title="从一句话开始">直接和伙伴聊聊，或点击右上角开始一段新对话。</Empty>
        ) : null}
      </div>
    )
  }

  const title =
    sessions.find(item => item.id === selected)?.title?.trim() ||
    inbox.find(note => note.session_id === selected)?.title?.trim() ||
    (selected === mainId ? '我的伙伴' : '新的对话')
  const lastReplyMessageId = messages.findLast(item => item.role === 'assistant' || item.role === 'user')?.id

  const refreshMessages = () => {
    void run(() => resume(selected))
  }

  const content = (
    <div className={`chat-page ${callView.isOpen ? 'sa-call-covered' : ''}`} inert={callView.isOpen}>
      <header className="chat-header">
        <button
          aria-label="返回会话列表"
          className="icon-button"
          onClick={() => {
            navigation.current++
            selectedRef.current = null
            setSelected(null)
            releaseRecording()
          }}
          type="button"
        >
          <IconArrowLeft />
        </button>
        <span className="avatar small">✦</span>
        <div>
          <strong>{title}</strong>
          <small>
            {stoppingId && (!turn || turn.request_id === stoppingId)
              ? '正在停止，等待确认'
              : turn?.running
                ? '正在回复'
                : connected
                  ? '与你保持连接'
                  : '连接中'}
          </small>
        </div>
        {turn?.running || pending.current ? (
          <button
            className="subtle"
            onClick={() => {
              const stop = async () => {
                const requestId = turn?.request_id ?? pending.current?.id
                if (!requestId) {
                  return
                }
                sessionStorage.setItem(cancellationKey(selected), requestId)
                setStoppingId(requestId)
                await cancellations.request({ sessionId: selected, requestId })
              }
              void stop().catch(error => {
                if (alive()) {
                  setFailure(errorText(error))
                }
              })
            }}
            type="button"
          >
            停止
          </button>
        ) : null}
      </header>
      <div className="message-scroll" ref={listRef}>
        {unread && (
          <button
            className="sa-inbox-jump"
            onClick={() => {
              if (!focusMediaDelivery(listRef.current, unread.message_id, unread.inbox_position)) {
                void loadDelivery(unread, true)
              }
            }}
            type="button"
          >
            查看新到的作品
          </button>
        )}
        {hasMore ? (
          <button
            className="load-more"
            disabled={busy}
            onClick={() =>
              run(async () => {
                const revision = navigation.current
                const current = () => alive() && selectedRef.current === selected && navigation.current === revision
                const before = olderCursor.current
                if (!before) {
                  return
                }
                const height = listRef.current?.scrollHeight ?? 0

                const result = await api.invoke('sessions.get_session_history', {
                  path: { session_id: selected },
                  query: { limit: 60, before_id: before }
                })

                if (current() && olderCursor.current === before) {
                  setMessages(previous => mergeMessages(result.messages, previous))
                  olderCursor.current = result.next_cursor
                  setHasMore(result.has_more)
                  requestAnimationFrame(() => {
                    if (current() && listRef.current) {
                      listRef.current.scrollTop += listRef.current.scrollHeight - height
                    }
                  })
                }
              })
            }
            type="button"
          >
            查看更早的消息
          </button>
        ) : null}
        {messages
          .filter(message => message.role === 'assistant' || message.role === 'user' || message.subtype)
          .map(message =>
            message.subtype === 'realtime_call' &&
            message.content_type === 'text' &&
            typeof message.call_duration_ms === 'number' ? (
              <QuoteUnit
                key={message.id}
                select={readOnly ? undefined : chooseQuote}
                target={{ message_id: message.id, part: 'message', index: 0 }}
              >
                <div className="remote-call-marker">
                  <button
                    className="sa-call-record"
                    onClick={event => callView.open(event.currentTarget, message.id)}
                    type="button"
                  >
                    <IconPhoneCall aria-hidden size={16} /> {callCopy.zh.call} ·{' '}
                    {formatCallDuration(message.call_duration_ms)}
                  </button>
                </div>
              </QuoteUnit>
            ) : (
              <Message
                api={api}
                assistantName={companion ? callIdentity.name || undefined : undefined}
                companion={companion}
                device={device}
                key={message.id}
                message={message}
                onReplaceBubble={(bubbleIndex, bubble) =>
                  setMessages(previous =>
                    previous.map(item =>
                      item.id === message.id && item.content_type === 'companion_reply'
                        ? {
                            ...item,
                            bubbles: item.bubbles.map((current, index) => (index === bubbleIndex ? bubble : current))
                          }
                        : item
                    )
                  )
                }
                openQuote={openQuote}
                refresh={refreshMessages}
                replace={
                  message.can_replace_reply && message.id === lastReplyMessageId
                    ? () => run(() => submit(undefined, message.id))
                    : undefined
                }
                replaceDisabled={readOnly || busy || Boolean(turn?.running) || Boolean(pending.current)}
                replacing={turn?.replace_reply_message_id === message.id}
                selectQuote={readOnly ? undefined : chooseQuote}
                userId={userId}
              />
            )
          )}
        {visibleTurn ? (
          <div className="message assistant">
            <div className="bubble">
              {visibleTurn.reply_to && (
                <QuoteStrip
                  copy={quoteCopy.zh}
                  onOpen={() => openQuote(visibleTurn.reply_to!.target)}
                  quote={visibleTurn.reply_to}
                  thumbnail={visibleTurn.reply_to.image_url && <img alt="" src={visibleTurn.reply_to.image_url} />}
                />
              )}
              {visibleTurn.bubbles.map((bubble, index) => {
                if (
                  companion &&
                  (bubble.type === 'image' || bubble.type === 'video') &&
                  (bubble.status !== 'ready' || bubble.followup)
                ) {
                  return liveSummary?.index === index ? (
                    <span className="sa-quote-status" key={index} role="status">
                      {quoteCopy.zh[liveSummary.state]}
                    </span>
                  ) : null
                }
                return <Bubble bubble={bubble} key={index} refresh={refreshMessages} />
              })}
              {visibleTurn.text ? (
                <p>{visibleTurn.text}</p>
              ) : visibleTurn.bubbles.length === 0 ? (
                <span className="typing">
                  <i />
                  <i />
                  <i />
                </span>
              ) : null}
              {!companion && visibleTurn.tools.length ? (
                <details className="reasoning">
                  <summary>正在处理你的请求 · 查看进度</summary>
                  {visibleTurn.tools.map(tool => (
                    <p className="tool-progress" key={tool.call_id}>
                      {tool.status === 'complete' ? '✓' : '◌'} {tool.name}
                    </p>
                  ))}
                </details>
              ) : null}
            </div>
          </div>
        ) : null}
        {error || failure ? (
          <Notice error={failure || error}>
            {!sessionInfo ? (
              <button disabled={busy} onClick={refreshMessages} type="button">
                重新读取会话
              </button>
            ) : retryMessage ? (
              <button onClick={() => run(() => submit(retryMessage))} type="button">
                重试回复
              </button>
            ) : pending.current ? (
              <button disabled={busy} onClick={() => run(() => submit())} type="button">
                确认并重试发送
              </button>
            ) : null}
          </Notice>
        ) : null}
      </div>
      {readOnly ? (
        <div className="read-only">自动化会话可查看，任务由原来的计划管理。</div>
      ) : sessionInfo ? (
        <form
          className="composer"
          onSubmit={event => {
            event.preventDefault()
            void run(() => submit())
          }}
        >
          {loadingQuote && <LoadingQuote copy={quoteCopy.zh} onRemove={clearQuote} />}
          {quote && (
            <QuoteStrip
              copy={quoteCopy.zh}
              onRemove={clearQuote}
              quote={quote}
              thumbnail={quote.image_url && <img alt="" src={quote.image_url} />}
            />
          )}
          {attachments.length > 0 ? (
            <div className="attachments">
              {attachments.map((attachment, index) => (
                <div key={index}>
                  <Media type={attachment.type} url={attachment.url} />
                  <button
                    aria-label="移除附件"
                    onClick={() => setAttachments(previous => previous.filter((_, item) => item !== index))}
                    type="button"
                  >
                    <IconX size={14} />
                  </button>
                </div>
              ))}
            </div>
          ) : null}
          {recording ? (
            <div className="recording-status">
              ● 录音中，点击麦克风完成{' '}
              <button onClick={releaseRecording} type="button">
                取消
              </button>
            </div>
          ) : null}
          <div className="composer-row">
            <button
              aria-label="添加图片"
              className="icon-button"
              disabled={busy || recording}
              onClick={() => fileRef.current?.click()}
              type="button"
            >
              <IconPhoto />
            </button>
            <textarea
              aria-label="消息"
              disabled={Boolean(pending.current)}
              maxLength={100000}
              onChange={event => {
                setDraft(event.target.value)
                sessionStorage.setItem(draftKey(selected), event.target.value)
              }}
              placeholder={transcribing ? '正在上传录音，请稍候…' : '说点什么…'}
              rows={1}
              value={draft}
            />
            <button
              aria-label={recording ? '完成录音' : '录制语音'}
              className={`icon-button ${recording ? 'recording' : ''}`}
              disabled={transcribing || Boolean(recordingUnavailable)}
              onClick={() => run(recordVoice)}
              title={recordingUnavailable || undefined}
              type="button"
            >
              {recording ? <IconSquare size={18} /> : <IconMicrophone />}
            </button>
            <button
              aria-label="开始实时通话"
              className="icon-button"
              disabled={
                !callEligible ||
                busy ||
                Boolean(turn?.running) ||
                Boolean(pending.current) ||
                Boolean(stoppingId) ||
                recording ||
                transcribing ||
                !window.isSecureContext ||
                !navigator.mediaDevices?.getUserMedia
              }
              onClick={event => {
                pauseMedia()
                callView.open(event.currentTarget)
                void realtimeCall.start()
              }}
              type="button"
            >
              <IconPhoneCall size={18} />
            </button>
            <button
              aria-label="发送"
              className="send-button"
              disabled={
                busy ||
                loadingQuote ||
                Boolean(turn?.running) ||
                recording ||
                transcribing ||
                (!draft.trim() && attachments.length === 0)
              }
              type="submit"
            >
              <IconSend size={20} />
            </button>
          </div>
          {recordingUnavailable ? <span className="muted">{recordingUnavailable}</span> : null}
          <FileInput
            multiple
            onFiles={files => {
              const target = selected
              void run(async () => {
                const images = await Promise.all(files.slice(0, 4).map(readImage))

                if (alive() && selectedRef.current === target) {
                  const next = [
                    ...attachmentsRef.current,
                    ...images.map(image => ({
                      type: 'image' as const,
                      url: image.url
                    }))
                  ].slice(0, 4)

                  if (next.reduce((sum, attachment) => sum + attachment.url.length, 0) > 10 * 1024 * 1024) {
                    throw new Error('图片总大小过大，请减少图片或缩小后再发送')
                  }

                  setAttachments(next)
                }
              })
            }}
            ref={fileRef}
          />
        </form>
      ) : null}
    </div>
  )

  return (
    <TopicFeedbackProvider api={api} gateway={gateway} key={selected} topicIds={topicIds}>
      <div className="sa-call-host remote-call-host">
        {content}
        {callView.isOpen && recordId && (
          <CallTranscriptPage
            close={callView.close}
            copy={callCopy.zh}
            key={recordId}
            load={(afterId, signal) =>
              api.invoke(
                'sessions.get_call',
                {
                  path: { session_id: selected, record_id: recordId },
                  query: { after_id: afterId }
                },
                { signal }
              )
            }
            name={callIdentity.name}
          />
        )}
        {liveOpen && (
          <LiveCallPage
            acknowledge={realtimeCall.receivedPart}
            avatar={
              callIdentity.avatar ? <img alt="" src={callIdentity.avatar} /> : <IconPhoneCall aria-hidden size={28} />
            }
            close={callView.close}
            copy={callCopy.zh}
            hangup={realtimeCall.hangup}
            icons={{
              mic: <IconMicrophone aria-hidden size={18} />,
              muted: <IconMicrophoneOff aria-hidden size={18} />,
              captions: <IconBadgeCc aria-hidden size={18} />,
              hangup: <IconPhoneOff aria-hidden size={18} />
            }}
            levels={realtimeCall.levels}
            mute={realtimeCall.toggleMute}
            name={callIdentity.name}
            snapshot={realtimeCall.snapshot}
          />
        )}
      </div>
    </TopicFeedbackProvider>
  )
}
