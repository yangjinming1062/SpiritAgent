import { presentationPorts } from '@/shared/presentation-ports'
import { notify } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'
import { errorMessage } from '@runtime'

import { ApiError } from '../../../../../shared/errors'
import { isRecord } from '../../../../../shared/is-record'
import { isRejectedConversationRequest } from '../chat-requests'
import type { PendingPromptItem } from '../chat-runtime-types'
import { FLUSH_DEBOUNCE_MS, returnChatDraft } from '../conversation-state'

import type { SubmissionBase } from './context'

/** 连发队列：合并等待项后按单批提交，turn_busy 时退回队列或有限指数退避。 */
export function createPendingQueue(base: SubmissionBase) {
  const {
    $chatSessionId,
    $chatMessageList,
    $chatMessageBodies,
    $chatTurnInFlight,
    $stoppingRequestId,
    $pendingPromptBatch,
    $unconfirmedSubmission
  } = base.state.stores

  const { markAssistantTerminal } = base.messages.api

  let flushTimer: ReturnType<typeof setTimeout> | null = null

  function pushPendingPrompt(item: PendingPromptItem): void {
    $pendingPromptBatch.set([...$pendingPromptBatch.get(), item])
  }

  function clearPendingPrompts(): void {
    $pendingPromptBatch.set([])
  }

  function schedulePendingFlush(): void {
    if ($pendingPromptBatch.get().length === 0) {
      return
    }

    if (flushTimer) {
      clearTimeout(flushTimer)
    }

    flushTimer = setTimeout(() => {
      flushTimer = null
      void base.actions.recoverUnconfirmedSubmission()
    }, FLUSH_DEBOUNCE_MS)
  }

  function cancelPendingFlush(): void {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
  }

  function submitPendingBatch(): void {
    if (
      !base.isCurrent() ||
      $chatTurnInFlight.get() ||
      $stoppingRequestId.get() !== null ||
      flushTimer !== null ||
      $unconfirmedSubmission.get()
    ) {
      return
    }

    const sessionId = $chatSessionId.get()

    if (!sessionId) {
      return
    }

    const pendingBatch = $pendingPromptBatch.get()

    if (pendingBatch.length === 0) {
      return
    }

    $chatTurnInFlight.set(true)

    const pendingIds = new Set(pendingBatch.map(p => p.messageId).filter((id): id is string => Boolean(id)))
    const list = $chatMessageList.get()
    const pendingRows = list.filter(item => pendingIds.has(item.id))

    const batchPayload = base.actions.preparePromptSubmission(
      {
        session_id: sessionId,
        response_preference: presentationPorts().getResponsePreference(),
        batch: pendingBatch.map(item => ({
          text: item.text,
          ...(item.replyTo ? { reply_to: item.replyTo } : {}),
          ...(item.attachments?.length
            ? { attachments: item.attachments.map(a => ({ file_url: a.url, type: a.type })) }
            : {})
        }))
      },
      pendingRows.map(row => row.id)
    )

    // 按原请求接手待发批次后才从队列移出，交接资格在这两个状态间保持阻塞。
    $pendingPromptBatch.set([])

    const submittedRevision = base.state.historyEditRevision

    // 重连只作废旧的回执查询。原 HTTP 请求仍须处理失败，接续提交期间跳过的对账。
    const ownsSubmission = (): boolean => {
      const active = base.state.submission.activeRequestId

      return (
        base.isCurrent() &&
        $chatSessionId.get() === sessionId &&
        $unconfirmedSubmission.get() === batchPayload &&
        (active === null || active === batchPayload.request_id) &&
        !base.actions.cancellationRequested(batchPayload.request_id)
      )
    }

    const inCall = (error: ApiError) =>
      isRecord(error.business.details) && error.business.details.realtime_call === true

    const submit = async (): Promise<void> => {
      try {
        await base.actions.submitPrepared(
          batchPayload,
          error => ownsSubmission() && base.state.historyEditRevision === submittedRevision && !inCall(error)
        )
      } catch (err: unknown) {
        base.actions.observeRejectedSubmission(batchPayload, err)

        if (!ownsSubmission()) {
          return
        }

        const turnBusy = err instanceof ApiError && err.code === 'turn_busy'

        if (
          err instanceof ApiError &&
          (err.code === 'quote_unavailable' ||
            ((err.status === 413 || err.status === 422) && pendingBatch.some(item => item.attachments?.length)) ||
            (turnBusy && inCall(err)))
        ) {
          $unconfirmedSubmission.set(null)

          if (base.state.submission.activeRequestId === batchPayload.request_id) {
            base.state.submission.activeRequestId = null
          }

          $chatTurnInFlight.set(false)

          const bodies = $chatMessageBodies.get()

          const draftText = pendingBatch
            .map(item => item.draft?.text ?? item.text)
            .filter(Boolean)
            .join('\n\n')

          const files = pendingBatch.flatMap(item => item.draft?.pending ?? [])
          const canRestore = pendingBatch.every(item => item.draft || !item.attachments?.length)
          const wouldMergeQuote = pendingRows.length > 1 && pendingBatch.some(item => item.replyTo)

          const draftQuote =
            err.code !== 'quote_unavailable' && pendingRows.length === 1 ? bodies[pendingRows[0].id]?.replyTo : null

          if (!canRestore || wouldMergeQuote || (!draftText && files.length === 0)) {
            // 单个草稿装不下原批次时保留消息与附件，并向用户说明未能发送。
            markAssistantTerminal({ error: errorMessage(err, getStrings().chat.sendFailed) })

            return submitPendingBatch()
          }

          // 已确认服务器拒绝这批输入，撤掉本地气泡并归还可编辑的草稿。
          $chatMessageBodies.patchRows(
            $chatMessageList.get().filter(item => !pendingIds.has(item.id)),
            {},
            pendingIds
          )

          returnChatDraft({
            session_id: sessionId,
            text: draftText,
            pending: files,
            replyTo: draftQuote,
            merge: true
          })
          notify({
            kind: turnBusy ? 'info' : 'error',
            message:
              err.code !== 'turn_busy'
                ? errorMessage(err, getStrings().chat.sendFailed)
                : getStrings().chat.callBusyRetry
          })

          return submitPendingBatch()
        }

        if (turnBusy && base.state.historyEditRevision !== submittedRevision) {
          // 另一个窗口的编辑先被接受；本批尚未落库，回到队列等该回合结束。
          $pendingPromptBatch.set([...pendingBatch, ...$pendingPromptBatch.get()])
          $unconfirmedSubmission.set(null)
          base.state.submission.submittedBubbleIds.clear()

          if (base.state.submission.activeRequestId === batchPayload.request_id) {
            base.state.submission.activeRequestId = null
          }

          schedulePendingFlush()

          return
        }

        if (isRejectedConversationRequest(err)) {
          base.actions.applySessionState({
            request_id: batchPayload.request_id,
            status: 'failed',
            running: false,
            error: errorMessage(err, getStrings().chat.sendFailed)
          })
          submitPendingBatch()
        } else {
          $chatTurnInFlight.set(false)
          void base.actions.recoverUnconfirmedSubmission(err)
        }
      }
    }

    void submit()
  }

  return {
    pushPendingPrompt,
    clearPendingPrompts,
    schedulePendingFlush,
    cancelPendingFlush,
    submitPendingBatch
  }
}
