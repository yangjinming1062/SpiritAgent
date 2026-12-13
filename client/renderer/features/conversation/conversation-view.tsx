import { useStore } from '@nanostores/react'
import { atom, computed } from 'nanostores'
import { createContext, type ReactNode, useContext, useLayoutEffect, useMemo } from 'react'

import { captureAuthScope } from '@/shared/lib/authed-api'
import { registerStorageClearHandler } from '@/shared/lib/storage'
import { $surfaceScreenLocked } from '@/shared/store/surfaces'
import { getStrings } from '@/shared/strings'
import type {
  ConversationScrollAnchor,
  MainConversationDraftSnapshot,
  PendingAttachment
} from '@client-shared/ipc/ui-state'
import type { ChatAttachment, MessageQuote, QuoteTarget } from '@protocol'

import { isResourceId } from '../../../../shared/resource-id'

import { stripAttachmentDirectives } from './chat-display-text'
import { type ConversationRuntime } from './chat-runtime'
import { $chatSessionId, getConversationRuntime, retainConversationRuntime } from './chat-store'
import type { ChatEditDraft } from './chat-store'

function createViewDraft() {
  return {
    version: 0,
    $chatEditDraft: atom<ChatEditDraft | null>(null),
    $text: atom(''),
    $quote: atom<MessageQuote | null>(null),
    $pendingQuote: atom<QuoteTarget | null>(null),
    $pending: atom<PendingAttachment[]>([]),
    $sending: atom(false),
    $reading: atom(0),
    $scrollAnchor: atom<ConversationScrollAnchor | null>(null)
  }
}

type ConversationViewDraft = ReturnType<typeof createViewDraft>

function createViewController(runtime: ConversationRuntime, draft: ConversationViewDraft) {
  const { $chatEditDraft, $text, $pending, $sending, $scrollAnchor } = draft

  const $retryableAssistantMessage = computed(
    [runtime.$retryableAssistantMessage, $chatEditDraft],
    (message, editing) => (editing ? null : message)
  )

  const $replaceableAssistantMessage = computed(
    [runtime.$replaceableAssistantMessage, $chatEditDraft],
    (message, editing) => (editing ? null : message)
  )

  const startEditingMessage = (messageId: string): void => {
    const sessionId = runtime.$chatSessionId.get()

    const message = runtime.$chatMessageList
      .get()
      .find(item => item.id === messageId && item.role === 'user' && item.subtype === undefined)

    const body = runtime.$chatMessageBodies.get()[messageId]

    if (
      !sessionId ||
      runtime.$chatSessionReadOnly.get() ||
      runtime.$chatTurnInFlight.get() ||
      runtime.hasUnconfirmedSubmission() ||
      runtime.$pendingPromptBatch.get().length > 0 ||
      !message?.backendMessageId ||
      !body
    ) {
      return
    }

    // 用户消息按空行拆泡时所有分段共用一个 backend id，附件只挂首个分段；从首段取回原附件供编辑期只读展示。
    const bodies = runtime.$chatMessageBodies.get()

    const first = runtime.$chatMessageList.get().find(item => item.backendMessageId === message.backendMessageId)
    const attachments = first && bodies[first.id]?.attachments

    $chatEditDraft.set({
      sessionId,
      sourceMessageId: message.backendMessageId,
      text: stripAttachmentDirectives(body.editableText ?? body.text).trim(),
      attachments
    })
  }

  function requireSessionId(): string {
    const id = runtime.$chatSessionId.get()

    if (!isResourceId(id) || !runtime.isCurrent() || !runtime.$historyHydrated.get()) {
      throw new Error(getStrings().chat.openMainSessionFailed)
    }

    return id
  }

  function enqueueDraftMessage(
    input: { text: string; attachments?: ChatAttachment[] },
    quote: MessageQuote | null,
    display = input,
    original?: { text: string; pending: PendingAttachment[] }
  ): void {
    requireSessionId()
    const messageId = runtime.pushUserMessage({ ...display, editableText: input.text, replyTo: quote ?? undefined })
    runtime.pushPendingPrompt({ ...input, messageId, replyTo: quote?.target, draft: original })
    runtime.schedulePendingFlush()

    if (draft.$quote.get() === quote) {
      draft.$quote.set(null)
    }
  }

  return {
    ...runtime,
    captureDraft() {
      const version = draft.version
      const current = captureAuthScope()

      return () => version === draft.version && runtime.isCurrent() && Boolean(current?.())
    },
    enqueueDraftMessage,
    requireSessionId,
    $quote: draft.$quote,
    $pendingQuote: draft.$pendingQuote,
    clearQuote() {
      draft.$pendingQuote.set(null)
      draft.$quote.set(null)
    },
    $chatEditDraft,
    $retryableAssistantMessage,
    $replaceableAssistantMessage,
    $text,
    $pending,
    $sending,
    $reading: draft.$reading,
    $scrollAnchor,
    startEditingMessage
  }
}

export type ConversationViewController = ReturnType<typeof createViewController>
export interface ConversationViewState {
  viewId: string
  runtime: ConversationRuntime
  controller: ConversationViewController
  active: boolean
  visible: boolean
  foreground: boolean
  eligible: boolean
  receiveExternalAttachments: boolean
}
const ConversationViewContext = createContext<ConversationViewState | null>(null)
const mainDrafts = new Map<string | null, ConversationViewDraft>()
export const $conversationViews = atom<ConversationViewState[]>([])
export const $mainConversationDraftRevision = atom(0)

function mainDraftFor(sessionId: string | null, migratePending = true): ConversationViewDraft {
  let draft = mainDrafts.get(sessionId)

  if (!draft) {
    const pendingDraft = sessionId === null || !migratePending ? undefined : mainDrafts.get(null)
    draft = pendingDraft ?? createViewDraft()

    if (pendingDraft) {
      mainDrafts.delete(null)
    } else {
      for (const store of [draft.$text, draft.$quote, draft.$pending, draft.$chatEditDraft, draft.$scrollAnchor]) {
        store.listen(() => $mainConversationDraftRevision.set($mainConversationDraftRevision.get() + 1))
      }
    }

    mainDrafts.set(sessionId, draft)
  }

  return draft
}

export function exportMainConversationDraftSnapshot(): MainConversationDraftSnapshot {
  return {
    selectedSessionId: $chatSessionId.get(),
    drafts: [...mainDrafts].map(([sessionId, draft]) => ({
      sessionId,
      text: draft.$text.get(),
      quote: draft.$quote.get(),
      pending: draft.$pending.get(),
      editing: draft.$chatEditDraft.get(),
      scrollAnchor: draft.$scrollAnchor.get()
    }))
  }
}

export function importMainConversationDraftSnapshot(snapshot: MainConversationDraftSnapshot): void {
  const incomingSessions = new Set(snapshot.drafts.map(entry => entry.sessionId))

  for (const [sessionId, draft] of mainDrafts) {
    draft.version++

    if (!incomingSessions.has(sessionId)) {
      if (!$conversationViews.get().some(view => view.controller.$text === draft.$text)) {
        mainDrafts.delete(sessionId)
      }

      draft.$text.set('')
      draft.$pendingQuote.set(null)
      draft.$quote.set(null)
      draft.$pending.set([])
      draft.$chatEditDraft.set(null)
      draft.$scrollAnchor.set(null)
    }
  }

  for (const entry of snapshot.drafts) {
    const draft = mainDraftFor(entry.sessionId, false)
    draft.$text.set(entry.text)
    draft.$pendingQuote.set(null)
    draft.$quote.set(entry.quote ?? null)
    draft.$pending.set(
      entry.pending.map(file =>
        file.type === 'video' && file.status === 'uploading'
          ? { ...file, status: 'error', error: getStrings().chat.attachment.uploadInterrupted }
          : file
      )
    )
    draft.$chatEditDraft.set(entry.editing)
    draft.$scrollAnchor.set(entry.scrollAnchor)
  }
}

export function forgetConversationDraft(sessionId: string): void {
  mainDrafts.delete(sessionId)

  $mainConversationDraftRevision.set($mainConversationDraftRevision.get() + 1)
}

export function ConversationViewProvider({
  viewId,
  sessionId,
  active = true,
  visible = true,
  foreground = true,
  receiveExternalAttachments = false,
  children
}: {
  viewId: string
  sessionId: string | null
  active?: boolean
  visible?: boolean
  foreground?: boolean
  receiveExternalAttachments?: boolean
  children: ReactNode
}): React.JSX.Element {
  const locked = useStore($surfaceScreenLocked)
  const runtime = getConversationRuntime(sessionId)
  const historyHydrated = useStore(runtime.$historyHydrated)
  const controller = useMemo(() => createViewController(runtime, mainDraftFor(sessionId)), [runtime, sessionId])

  const state = useMemo<ConversationViewState>(
    () => ({
      viewId,
      runtime,
      controller,
      active,
      visible,
      foreground,
      eligible: sessionId !== null && historyHydrated && active && visible && foreground && !locked,
      receiveExternalAttachments
    }),
    [
      viewId,
      runtime,
      controller,
      sessionId,
      historyHydrated,
      active,
      visible,
      foreground,
      receiveExternalAttachments,
      locked
    ]
  )

  useLayoutEffect(() => retainConversationRuntime(runtime), [runtime])
  useLayoutEffect(() => {
    $conversationViews.set([...$conversationViews.get().filter(view => view.viewId !== viewId), state])

    return () => {
      $conversationViews.set($conversationViews.get().filter(view => view !== state))
    }
  }, [state, viewId, runtime])

  return <ConversationViewContext.Provider value={state}>{children}</ConversationViewContext.Provider>
}

export function useConversationView(): ConversationViewState {
  const view = useContext(ConversationViewContext)

  if (!view) {
    throw new Error('ConversationViewProvider is missing')
  }

  return view
}

export function isConversationActive(sessionId: string | null): boolean {
  return $conversationViews.get().some(view => view.runtime.$chatSessionId.get() === sessionId && view.eligible)
}

registerStorageClearHandler(() => {
  mainDrafts.clear()
  $mainConversationDraftRevision.set(0)
  $conversationViews.set([])
})
