import { blobToDataUrl } from '@/shared/lib/blob-data-url'
import { failureText } from '@/shared/lib/ipc-error'
import { fileApi, resolveDroppedFiles } from '@/shared/platform/desktop'
import { $auth } from '@/shared/store/auth'
import { notify, notifyError } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'
import { isPendingAttachment, MAX_IMAGE_URL_LENGTH, type PendingAttachment } from '@client-shared/ipc/ui-state'
import { isChatUploadUrl } from '@ipc/contracts'

import { checkedImage } from './chat-attachment-content'
import { basename } from './chat-path'
import { retainConversationRuntime } from './chat-store'
import { beginConversationInputActivity } from './conversation-input-busy'
import type { ConversationViewController, ConversationViewState } from './conversation-view'

const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'heic', 'heif', 'tiff', 'tif', 'avif', 'jxl']
const VIDEO_EXTENSIONS = ['mp4', 'mov']

function fromPath(path: string, kind: PendingAttachment['type']): PendingAttachment {
  if (kind === 'image') {
    return { type: 'image', value: path, fileName: basename(path) }
  }

  if (kind === 'video') {
    return { type: 'video', path, status: 'uploading' }
  }

  return { type: kind, path }
}

function append(controller: ConversationViewController, items: PendingAttachment[]) {
  const files = items.filter(item => isPendingAttachment(item, controller.$chatSessionId.get()))

  if (files.length !== items.length) {
    notify({ kind: 'error', message: getStrings().chat.filesHandoffFailed })
  }

  if (files.length) {
    controller.$pending.set([...controller.$pending.get(), ...files])
  }

  return files
}

export function receiveFiles(controller: ConversationViewController, paths: readonly string[]): void {
  const files = append(
    controller,
    paths.map(path => fromPath(path, 'file'))
  )

  if (files.length) {
    notify({ message: getStrings().chat.filesReceived(files.length) })
  }
}

// 草稿独占占位项。用户删除后，迟到的上传回执不会再写入列表。
async function uploadVideos(view: ConversationViewState, files: PendingAttachment[]) {
  const auth = $auth.get()
  const current = view.controller.captureDraft()
  const { $pending } = view.controller

  if (!current() || auth.kind !== 'authenticated') {
    return
  }

  for (const item of files) {
    if (item.type !== 'video' || item.status !== 'uploading' || !$pending.get().includes(item)) {
      continue
    }

    if (!current()) {
      return
    }

    let replacement: PendingAttachment

    try {
      const sessionId = view.controller.requireSessionId()

      if (!current() || !$pending.get().includes(item)) {
        continue
      }

      const { url } = await fileApi().uploadVideoForAttach({
        path: item.path,
        sessionId,
        authSessionId: auth.snapshot.sessionId
      })

      if (!isChatUploadUrl(url, sessionId, 'video')) {
        throw new Error(getStrings().chat.submit.videoUploadFailed)
      }

      replacement = { ...item, status: 'ready', url }
    } catch (error) {
      replacement = { ...item, status: 'error', error: failureText(error, getStrings().chat.submit.videoUploadFailed) }
    }

    if (current() && $pending.get().includes(item)) {
      $pending.set($pending.get().map(file => (file === item ? replacement : file)))
    }
  }
}

export function retryVideo(view: ConversationViewState, item: PendingAttachment) {
  if (item.type !== 'video' || item.status !== 'error') {
    return
  }

  return prepare(view, async () => [fromPath(item.path, 'video')], getStrings().chat.submit.videoUploadFailed, item)
}

async function prepare(
  view: ConversationViewState,
  read: () => Promise<PendingAttachment[]>,
  fallback: string,
  retry?: PendingAttachment
) {
  const current = view.controller.captureDraft()

  if (!view.eligible || !current()) {
    return
  }

  const finish = beginConversationInputActivity('uploading')
  const release = retainConversationRuntime(view.runtime)
  const { $reading, $pending } = view.controller
  $reading.set($reading.get() + 1)

  try {
    const items = await read().finally(() => $reading.set($reading.get() - 1))

    if (!current()) {
      return
    }

    if (retry) {
      $pending.set($pending.get().map(file => (file === retry ? items[0] : file)))
    } else {
      append(view.controller, items)
    }

    await uploadVideos(view, items)
  } catch (error) {
    if (current()) {
      notifyError(error, fallback)
    }
  } finally {
    finish()
    release()
  }
}

export function pickAttachment(kind: PendingAttachment['type'], view: ConversationViewState) {
  const picker = getStrings().chat.picker

  return prepare(
    view,
    async () => {
      const options = {
        file: { title: picker.selectFile },
        folder: { title: picker.selectFolder, directories: true },
        image: { title: picker.selectImage, filters: [{ extensions: IMAGE_EXTENSIONS, name: picker.imageFilterName }] },
        video: { title: picker.selectVideo, filters: [{ extensions: VIDEO_EXTENSIONS, name: picker.videoFilterName }] }
      }

      const paths = await fileApi().selectPaths({ ...options[kind], multiple: true })

      return paths.map(path => {
        if (kind === 'file') {
          const ext = path.split('.').at(-1)?.toLowerCase() ?? ''

          if (VIDEO_EXTENSIONS.includes(ext)) {
            return fromPath(path, 'video')
          }

          if (IMAGE_EXTENSIONS.includes(ext)) {
            return fromPath(path, 'image')
          }
        }

        return fromPath(path, kind)
      })
    },
    picker.openFailed
  )
}

export function attachFiles(view: ConversationViewState, files: File[], source: 'drop' | 'paste') {
  const chat = getStrings().chat

  return prepare(
    view,
    async () => {
      const auth = $auth.get()

      if (auth.kind !== 'authenticated') {
        throw new Error(chat.filesHandoffFailed)
      }

      if (source === 'drop') {
        const paths = await resolveDroppedFiles(files, auth.snapshot.sessionId)

        return paths.map(path => fromPath(path, 'file'))
      }

      const items: PendingAttachment[] = []

      for (const file of files) {
        if (file.type.startsWith('image/')) {
          if (!file.size) {
            throw new Error(chat.submit.imageReadFailed(file.name))
          }

          if ((file.size * 4) / 3 > MAX_IMAGE_URL_LENGTH) {
            throw new Error(chat.submit.imageTooLarge)
          }

          items.push({ type: 'image', fileName: file.name, value: checkedImage(await blobToDataUrl(file)) })
        } else {
          const [path] = await resolveDroppedFiles([file], auth.snapshot.sessionId)

          if (!path) {
            throw new Error(chat.filesHandoffFailed)
          }

          items.push(fromPath(path, file.type.startsWith('video/') ? 'video' : 'file'))
        }
      }

      return items
    },
    chat.filesHandoffFailed
  )
}
