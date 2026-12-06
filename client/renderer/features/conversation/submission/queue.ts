import { currentClearEpoch } from '@/shared/lib/storage'
import { presentationPorts } from '@/shared/presentation-ports'
import { notify } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'
import { errorMessage, sleep } from '@runtime'

import { ApiError } from '../../../../../shared/errors'
import { isRecord } from '../../../../../shared/is-record'
import { isRejectedConversationRequest, submitConversationTurn } from '../chat-requests'
import type { PendingPromptItem } from '../chat-runtime-types'
import { $chatDraftFromUndo, FLUSH_DEBOUNCE_MS } from '../conversation-state'

import type { PendingQueueProjection, SubmissionBase, SubmissionPeers } from './context'

/** 连发队列：合并等待项后按单批提交，turn_busy 时退回队列或有限指数退避。 */
export function createPendingQueue(base: SubmissionBase, peers: SubmissionPeers): PendingQueueProjection {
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
      void peers.recoverUnconfirmedSubmission()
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

    const batchPayload = peers.preparePromptSubmission(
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
    const submittedGeneration = base.state.submission.submissionGeneration
    const epoch = currentClearEpoch()

    const ownsSubmission = (): boolean =>
      base.isCurrent() &&
      epoch === currentClearEpoch() &&
      submittedGeneration === base.state.submission.submissionGeneration &&
      $chatSessionId.get() === sessionId &&
      peers.isPromptUnconfirmed(batchPayload.request_id) &&
      !peers.cancellationRequested(batchPayload.request_id)

    const submitWithRetry = async (attempt = 0): Promise<void> => {
      if (!ownsSubmission()) {
        return
      }

      try {
        presentationPorts().setSpriteState('thinking')
        peers.acceptPromptSubmission(await submitConversationTurn(batchPayload))
      } catch (err: unknown) {
        peers.observeRejectedSubmission(batchPayload, err)

        if (!ownsSubmission()) {
          return
        }

        const turnBusy = err instanceof ApiError && err.code === 'turn_busy'

        if (
          err instanceof ApiError &&
          (err.code === 'quote_unavailable' ||
            (turnBusy && isRecord(err.business.details) && err.business.details.realtime_call === true))
        ) {
          $unconfirmedSubmission.set(null)

          if (base.state.submission.activeRequestId === batchPayload.request_id) {
            base.state.submission.activeRequestId = null
          }

          $chatTurnInFlight.set(false)
          presentationPorts().setSpriteState('idle', { force: true })

          const bodies = $chatMessageBodies.get()

          const draftText = pendingRows
            .map(row => bodies[row.id]?.text ?? '')
            .filter(Boolean)
            .join('\n\n')

          const draftAttachments = pendingRows.flatMap(row => bodies[row.id]?.attachments ?? [])

          const canRestore =
            draftAttachments.length <= 1 && draftAttachments.every(attachment => attachment.type === 'image')

          const wouldMergeQuote = pendingRows.length > 1 && pendingBatch.some(item => item.replyTo)

          const draftQuote =
            err.code !== 'quote_unavailable' && pendingRows.length === 1 ? bodies[pendingRows[0].id]?.replyTo : null

          if (!canRestore || wouldMergeQuote || (!draftText && draftAttachments.length === 0)) {
            // 单个草稿装不下原批次时保留消息与附件，并向用户说明未能发送。
            markAssistantTerminal({ error: errorMessage(err, getStrings().chat.sendFailed) })

            return
          }

          // 已确认服务器拒绝这批输入，撤掉本地气泡并归还可编辑的草稿。
          $chatMessageList.set($chatMessageList.get().filter(item => !pendingIds.has(item.id)))

          for (const id of pendingIds) {
            $chatMessageBodies.setKey(id, undefined)
          }

          $chatDraftFromUndo.set({
            session_id: sessionId,
            text: draftText,
            attachments: draftAttachments,
            replyTo: draftQuote,
            merge: true
          })
          notify({
            kind: 'info',
            message:
              err.code === 'quote_unavailable'
                ? errorMessage(err, getStrings().chat.sendFailed)
                : getStrings().chat.callBusyRetry
          })

          return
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

        if (turnBusy && attempt < 3) {
          await sleep(50 * Math.pow(2, attempt))

          if (peers.cancellationRequested(batchPayload.request_id)) {
            peers.observeRejectedSubmission(batchPayload, err)

            return
          }

          return submitWithRetry(attempt + 1)
        }

        const active = base.state.submission.activeRequestId

        if (active !== null && active !== batchPayload.request_id) {
          return
        }

        presentationPorts().setSpriteState('idle', { force: true })

        if (isRejectedConversationRequest(err)) {
          peers.applySessionState({
            request_id: batchPayload.request_id,
            status: 'failed',
            running: false,
            error: errorMessage(err, getStrings().chat.sendFailed)
          })
          submitPendingBatch()
        } else {
          $chatTurnInFlight.set(false)
          void peers.recoverUnconfirmedSubmission()
        }
      }
    }

    void submitWithRetry()
  }

  return {
    pushPendingPrompt,
    clearPendingPrompts,
    schedulePendingFlush,
    cancelPendingFlush,
    submitPendingBatch
  }
}
