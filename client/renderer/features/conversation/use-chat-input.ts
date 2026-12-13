import { useStore } from '@nanostores/react'
import { type ClipboardEvent, type DragEvent, useEffect } from 'react'

import { useVoiceRecorder } from '@/features/speech'

import { attachFiles, receiveFiles } from './chat-attach-picker'
import type { ConversationInputProps } from './conversation-input'
import { beginConversationInputActivity } from './conversation-input-busy'
import { $pendingExternalAttachment, $returnedDrafts } from './conversation-state'
import { useConversationView } from './conversation-view'
import { useChatSubmit } from './use-chat-submit'

export function useChatInput({ isReadOnlySession }: { isReadOnlySession: boolean }) {
  const view = useConversationView()
  const { controller } = view
  const chatSessionId = useStore(controller.$chatSessionId)
  const turnInFlight = useStore(controller.$chatTurnInFlight)
  const lastStreaming = useStore(controller.$lastAssistantStreaming)
  const pendingBatch = useStore(controller.$pendingPromptBatch)
  const unconfirmed = useStore(controller.$unconfirmedSubmission)
  const reading = useStore(controller.$reading) > 0
  const submit = useChatSubmit(isReadOnlySession)
  const writable = view.eligible && !isReadOnlySession && !submit.editing

  const { recording, uploadingVoice, start, stop, cancel } = useVoiceRecorder({
    beginInputActivity: beginConversationInputActivity,
    eligible: view.eligible,
    isReadOnlySession,
    runtime: controller
  })

  useEffect(() => {
    if (!writable || !chatSessionId || submit.sending) {
      return
    }

    return $returnedDrafts.subscribe(drafts => {
      const batch = drafts[chatSessionId]

      if (!batch || $returnedDrafts.get()[chatSessionId] !== batch) {
        return
      }

      $returnedDrafts.setKey(chatSessionId, undefined)
      const { $text, $pending, $quote } = controller

      for (const draft of batch) {
        const text = $text.get()
        const pending = $pending.get()
        const files = draft.pending ?? []

        if (!$quote.get() && draft.replyTo) {
          $quote.set(draft.replyTo)
        }

        // 撤回回执和广播可能重复到达，同一条消息内的相同图片仍须保留。
        if (
          !draft.merge &&
          (text === draft.text || text.startsWith(draft.text + '\n\n')) &&
          files.every((image, i) => {
            const item = pending[i]

            return item?.type === 'image' && image.type === 'image' && item.value === image.value
          })
        ) {
          continue
        }

        $text.set([draft.text, text].filter(Boolean).join('\n\n'))

        if (files.length) {
          $pending.set([...files, ...pending])
        }
      }
    })
  }, [chatSessionId, controller, writable, submit.sending])

  useEffect(() => {
    if (!writable || !view.receiveExternalAttachments) {
      return
    }

    return $pendingExternalAttachment.subscribe(paths => {
      if (!paths.length || $pendingExternalAttachment.get() !== paths) {
        return
      }

      $pendingExternalAttachment.set([])
      receiveFiles(controller, paths)
    })
  }, [controller, view.receiveExternalAttachments, writable])

  function handleDrop(e: DragEvent) {
    if (!e.dataTransfer.files.length) {
      return
    }

    e.preventDefault()
    e.stopPropagation()

    if (writable) {
      void attachFiles(view, Array.from(e.dataTransfer.files), 'drop')
    }
  }

  function handlePaste(e: ClipboardEvent) {
    if (!e.clipboardData.files.length) {
      return
    }

    e.preventDefault()

    if (writable) {
      void attachFiles(view, Array.from(e.clipboardData.files), 'paste')
    }
  }

  const inputProps: Omit<ConversationInputProps, 'variant'> = {
    onCancelEdit: submit.cancelEdit,
    onDrop: handleDrop,
    onPaste: handlePaste,
    startRecording: start,
    stopRecording: stop,
    cancelRecording: cancel,
    onSend: () => void submit.send(),
    onSetText: submit.setText,
    onStop: () => void submit.handleStop(),
    submit: {
      checkSubmission: !!unconfirmed && !turnInFlight && !submit.sending && !submit.stopping,
      canStop: submit.stopping || unconfirmed !== null || (turnInFlight && controller.activeRequestId() !== null),
      editAttachments: submit.editing?.attachments,
      editMessageId: submit.editing?.sourceMessageId,
      isGenerating: submit.sending || submit.stopping || pendingBatch.length > 0 || turnInFlight || lastStreaming,
      isReadOnlySession,
      pending: submit.editing ? [] : submit.pending,
      recording,
      uploadingVoice,
      sending: submit.sending || reading,
      stopping: submit.stopping,
      text: submit.text
    }
  }

  return { handleDrop, inputProps }
}
