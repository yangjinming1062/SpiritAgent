import { useStore } from '@nanostores/react'

import { $slashCommandMeta, fetchSlashCommandMeta, parseSlashInput } from '@/shared/lib/slash-commands'
import { presentationPorts } from '@/shared/presentation-ports'
import { notify, notifyError } from '@/shared/store/notifications'
import { $presentation } from '@/shared/store/presentation'
import { $surfaceRole } from '@/shared/store/surfaces'
import { getStrings } from '@/shared/strings'
import { confirmAction } from '@/ui'

import { prepareChatAttachmentContent } from './chat-attachment-content'
import { executeSlashCommand } from './chat-slash'
import { retainConversationRuntime } from './chat-store'
import { beginConversationInputActivity } from './conversation-input-busy'
import { $conversationViews, useConversationView } from './conversation-view'
import { conversationVoiceSink } from './voice-link'

export function useChatSubmit(isReadOnlySession: boolean) {
  const view = useConversationView()
  const controller = view.controller

  const { $chatEditDraft, $chatMessageList, $chatSessionId, $chatTurnInFlight, $pendingPromptBatch } = controller

  const text = useStore(controller.$text)
  const pending = useStore(controller.$pending)
  const sending = useStore(controller.$sending)
  const stoppingRequestId = useStore(controller.$stoppingRequestId)

  const setSending = (sending: boolean) => controller.$sending.set(sending)
  const editing = useStore($chatEditDraft)

  async function send() {
    const requestCurrent = controller.captureDraft()
    const eligible = () => requestCurrent() && view.eligible && $conversationViews.get().includes(view)

    if (!eligible()) {
      return
    }

    const onPreCheckFail = (message: string) => notifyError(message, getStrings().common.operationFailed)

    const edit = $chatEditDraft.get()
    const currentText = edit?.text ?? controller.$text.get()
    const currentPending = edit ? [] : controller.$pending.get()
    const currentSending = controller.$sending.get()

    if (isReadOnlySession) {
      return
    }

    const trimmed = currentText.trim()

    if (currentSending || controller.$reading.get() || (!edit && controller.$pendingQuote.get())) {
      return
    }

    const video = currentPending.find(file => file.type === 'video' && file.status !== 'ready')

    if (video?.type === 'video') {
      const submit = getStrings().chat.submit
      notify({
        kind: video.status === 'error' ? 'error' : 'info',
        message: video.status === 'error' ? submit.videoUploadFailed : submit.videoUploading
      })

      return
    }

    if (!trimmed && !currentPending.length) {
      return
    }

    if (!edit && trimmed === '/') {
      return
    }

    if (edit) {
      // 编辑时效检查：草稿归属、在途回合与源消息须同时成立；确认弹窗等待期间历史可能被事件改写，提交前复用同一检查。
      const editSourceIndex = (): number =>
        $chatMessageList
          .get()
          .findLastIndex(
            item => item.role === 'user' && item.backendMessageId === edit.sourceMessageId && item.subtype === undefined
          )

      const editStale = (sourceIndex: number): boolean =>
        edit.sessionId !== $chatSessionId.get() ||
        $chatTurnInFlight.get() ||
        controller.hasUnconfirmedSubmission() ||
        $pendingPromptBatch.get().length > 0 ||
        sourceIndex < 0

      const sourceIndex = editSourceIndex()

      if (editStale(sourceIndex)) {
        if (controller.hasUnconfirmedSubmission()) {
          void controller.recoverUnconfirmedSubmission()
        }

        onPreCheckFail(getStrings().chat.edit.stale)

        return
      }

      const hasLaterUserMessage = $chatMessageList
        .get()
        .slice(sourceIndex + 1)
        .some(item => item.role === 'user' && item.backendMessageId !== undefined && item.subtype === undefined)

      if (hasLaterUserMessage) {
        const editStrings = getStrings().chat.edit

        if (
          !(await confirmAction({
            confirmLabel: editStrings.confirmLabel,
            description: editStrings.confirmDescription,
            title: editStrings.confirmTitle
          }))
        ) {
          return
        }
      }

      // 等待确认时，来源窗口可能已冻结，不能在快照捕获后开始新的提交。
      const presentation = $presentation.get()

      const inputEnabled =
        $surfaceRole.get() === 'desktop'
          ? presentation.effectiveMode === 'desktop' && presentation.status === 'active'
          : presentation.windowInputEnabled

      if (!eligible() || !inputEnabled || $chatEditDraft.get() !== edit || controller.$sending.get()) {
        return
      }

      if (editStale(editSourceIndex())) {
        onPreCheckFail(getStrings().chat.edit.stale)

        return
      }

      setSending(true)
      $chatTurnInFlight.set(true)
      conversationVoiceSink().cancel($chatSessionId.get())

      const submission = controller.preparePromptSubmission({
        session_id: edit.sessionId,
        edit_message_id: edit.sourceMessageId,
        response_preference: presentationPorts().getResponsePreference(),
        text: trimmed
      })

      try {
        await controller.submitPrepared(submission)

        if ($chatEditDraft.get() === edit) {
          $chatEditDraft.set(null)
        }
      } catch (err) {
        // 已收到修订事件时，服务端已接受；迟到的请求失败不能中止新回合。
        if (
          requestCurrent() &&
          $chatSessionId.get() === edit.sessionId &&
          $chatEditDraft.get() === edit &&
          controller.isPromptUnconfirmed(submission.request_id) &&
          !controller.cancellationRequested(submission.request_id)
        ) {
          $chatTurnInFlight.set(false)
          notifyError(err, getStrings().chat.edit.failed)
        }

        controller.submissionFailed(submission, err)
      } finally {
        setSending(false)
      }

      return
    }

    const parsed = parseSlashInput(trimmed)

    if (parsed) {
      if (currentPending.length) {
        onPreCheckFail(getStrings().chat.slash.pendingAttachment)

        return
      }

      if (parsed.command) {
        await executeSlashCommand(parsed.command, parsed.args, controller, eligible)

        return
      }

      const commands = $slashCommandMeta.get()
      const dict = getStrings()

      if (!commands) {
        onPreCheckFail(commands === null ? dict.chat.slash.loadFailed : dict.common.loading)
        void fetchSlashCommandMeta()
      } else {
        onPreCheckFail(dict.chat.submit.unknownCommand(parsed.name))
      }

      return
    }

    setSending(true)
    conversationVoiceSink().cancel($chatSessionId.get())

    const quote = controller.$quote.get()

    const release = retainConversationRuntime(view.runtime)

    const finishPreparation = beginConversationInputActivity(
      currentPending.some(file => file.type === 'image') ? 'uploading' : 'submitting'
    )

    try {
      const content = await prepareChatAttachmentContent(trimmed, currentPending, controller)

      if (!content) {
        return
      }

      // 等待期间切走会话时不提交，正文与附件仍归来源会话的草稿。
      if (!eligible()) {
        return
      }

      // 读取期间可以追加附件；移除、替换或恢复其他草稿时不能发送旧文件。
      const attached = controller.$pending.get()

      if (currentPending.some((file, index) => attached[index] !== file)) {
        notify({ kind: 'info', message: getStrings().chat.submit.attachmentsChanged })

        return
      }

      const { attachments, displayText, promptText } = content
      controller.enqueueDraftMessage(
        { text: promptText, attachments },
        quote,
        { text: displayText, attachments },
        currentPending.length ? { text: currentText, pending: currentPending } : undefined
      )

      if (controller.$text.get() === currentText) {
        controller.$text.set('')
      }

      if (currentPending.length) {
        controller.$pending.set(attached.slice(currentPending.length))
      }
    } catch (err) {
      if (eligible()) {
        notifyError(err, getStrings().chat.sendFailed)
      }
    } finally {
      release()
      finishPreparation()
      setSending(false)
    }
  }

  async function handleStop() {
    if (!controller.isCurrent() || !view.eligible) {
      return
    }

    conversationVoiceSink().cancel($chatSessionId.get())
    await controller.stopActiveTurn()
  }

  return {
    cancelEdit: () => {
      if (!controller.$sending.get()) {
        $chatEditDraft.set(null)
      }
    },
    editing,
    handleStop,
    pending,
    send,
    sending,
    stopping:
      stoppingRequestId !== null &&
      (!controller.activeRequestId() || stoppingRequestId === controller.activeRequestId()),
    setText: (text: string) => {
      const edit = $chatEditDraft.get()

      if (edit) {
        $chatEditDraft.set({ ...edit, text })
      } else {
        controller.$text.set(text)
      }
    },
    text: editing?.text ?? text
  }
}
