import { failureText } from '@/shared/lib/ipc-error'
import { fileApi } from '@/shared/platform/desktop'
import { notify } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'
import { isImageDataUrl, MAX_IMAGE_URL_LENGTH, type PendingAttachment } from '@client-shared/ipc/ui-state'
import type { ChatAttachment } from '@protocol'

import { basename } from './chat-path'
import type { ConversationViewController } from './conversation-view'

export function checkedImage(url: string): string {
  if (url.length > MAX_IMAGE_URL_LENGTH) {
    throw new Error(getStrings().chat.submit.imageTooLarge)
  }

  if (!isImageDataUrl(url)) {
    throw new Error(getStrings().chat.attachment.invalidImage)
  }

  return url
}

export async function prepareChatAttachmentContent(
  text: string,
  pending: PendingAttachment[],
  controller: ConversationViewController
) {
  const submit = getStrings().chat.submit
  const current = controller.captureDraft()
  const attachments: ChatAttachment[] = []
  const lines = text ? [text] : []

  for (const item of pending) {
    if (!current()) {
      return null
    }

    if (item.type === 'image') {
      const path = item.value

      if (path.startsWith('data:')) {
        attachments.push({ type: 'image', url: checkedImage(path) })
      } else if (/^https?:\/\//.test(path)) {
        attachments.push({ type: 'image', url: path })
      } else {
        try {
          attachments.push({ type: 'image', url: checkedImage(await fileApi().readImageForAttach(path)) })
        } catch (error) {
          if (current()) {
            const { $pending } = controller
            notify({
              kind: 'error',
              message: submit.imageReadFailed(basename(path)),
              detail: failureText(error, getStrings().chat.attachment.invalidImage),
              action: {
                label: submit.attachAsFile,
                onClick: () => {
                  if (current() && $pending.get().includes(item)) {
                    $pending.set($pending.get().map(file => (file === item ? { type: 'file', path } : file)))
                  }
                }
              }
            })
          }

          return null
        }
      }
    } else if (item.type === 'video') {
      if (item.status !== 'ready') {
        throw new Error(submit.videoUploadFailed)
      }

      attachments.push({ type: 'video', url: item.url })
    } else {
      lines.push(`@${item.type}:${item.path}`)
    }
  }

  const displayText = lines.join('\n')

  return {
    displayText,
    promptText: displayText || (attachments[0]?.type === 'video' ? submit.promptVideo : submit.promptImage),
    attachments: attachments.length ? attachments : undefined
  }
}
