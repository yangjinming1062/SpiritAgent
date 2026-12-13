import { useStore } from '@nanostores/react'
import { useEffect } from 'react'

import { captureAuthScope } from '@/shared/lib/authed-api'
import { failureText } from '@/shared/lib/ipc-error'
import { registerStorageClearHandler } from '@/shared/lib/storage'
import { shellApi } from '@/shared/platform/desktop'
import { $auth } from '@/shared/store/auth'
import { notify } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'
import { retryLocalIpc } from '@runtime'

import { receiveFiles } from './chat-attach-picker'
import { $chatSessionId } from './chat-store'
import { beginConversationInputActivity } from './conversation-input-busy'
import { useConversationView } from './conversation-view'

let received: string | null = null
let reading = false
let queued: (() => void) | undefined

export function usePendingConversationFeed(): void {
  const { eligible, receiveExternalAttachments, controller } = useConversationView()
  const sessionId = useStore(controller.$chatSessionId)
  const selected = useStore($chatSessionId)
  const readOnly = useStore(controller.$chatSessionReadOnly)
  const hydrated = useStore(controller.$historyHydrated)
  const auth = useStore($auth)
  const authSessionId = auth.kind === 'authenticated' ? auth.snapshot.sessionId : null

  useEffect(() => {
    const current = captureAuthScope()

    if (
      !eligible ||
      !receiveExternalAttachments ||
      !hydrated ||
      readOnly ||
      !sessionId ||
      selected !== sessionId ||
      !authSessionId ||
      !current
    ) {
      return
    }

    let disposed = false

    const take = async (): Promise<void> => {
      if (disposed || !current() || $chatSessionId.get() !== sessionId) {
        return
      }

      if (reading) {
        queued = () => void take()

        return
      }

      reading = true
      const finish = beginConversationInputActivity('uploading')

      try {
        const live = () => current() && !disposed && $chatSessionId.get() === sessionId

        while (live()) {
          const next = await retryLocalIpc(
            () => shellApi().chat.takePendingFeed(authSessionId, sessionId, received),
            live
          )

          if (!live() || next === null) {
            return
          }

          if (
            !next?.id ||
            next.id === received ||
            !Array.isArray(next.paths) ||
            !next.paths.length ||
            next.paths.some(path => typeof path !== 'string' || !path)
          ) {
            throw new Error(getStrings().chat.filesHandoffFailed)
          }

          receiveFiles(controller, next.paths)
          received = next.id
        }
      } catch (error) {
        if (current()) {
          const t = getStrings()
          notify({
            kind: 'error',
            message: t.chat.filesHandoffFailed,
            detail: failureText(error, t.common.operationFailed),
            action: disposed ? undefined : { label: t.common.retry, onClick: () => void take() }
          })
        }
      } finally {
        finish()

        if (current()) {
          reading = false
          const next = queued
          queued = undefined
          next?.()
        }
      }
    }

    const stop = shellApi().chat.onPendingFeed(target => {
      if (target === sessionId) {
        void take()
      }
    })

    queueMicrotask(() => void take())

    return () => {
      disposed = true
      stop()
    }
  }, [eligible, receiveExternalAttachments, controller, sessionId, selected, hydrated, readOnly, authSessionId])
}

registerStorageClearHandler(() => {
  received = null
  reading = false
  queued = undefined
})
