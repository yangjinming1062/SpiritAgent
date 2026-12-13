import { randomUUID } from 'node:crypto'

import { nativeImage } from 'electron'
import type { BrowserWindow, Dialog, WebContents } from 'electron'

import { isResourceId } from '../../../shared/resource-id'
import { DATA_URL_READ_MAX_BYTES, readUserSelectedFile } from '../security/hardening'
import { assertUserSelectedPath, MAX_SELECTED_PATHS, registerUserSelectedPaths } from '../security/user-selected-paths'
import type { MainIpc } from '../shared/ipc'
import { dataUrlFromBuffer, mimeTypeForPath } from '../shared/mime'
import { broadcastToRenderers } from '../shared/utils'

interface FilesIpcDeps {
  electron: {
    dialog: Dialog
    getMainWindow: () => BrowserWindow | null | undefined
  }
  ipcMain: MainIpc
  authIdentity: () => string | null
  isFeedSender: (sender: WebContents) => boolean
  isFeedReceiver: (sender: WebContents) => boolean
}

// 聊天图片附件体量护栏：data URL 走 WS 单帧 + 视觉模型请求体，超过边长/字节任一上限时降采样并重编码 JPEG。
const IMAGE_ATTACH_MAX_EDGE = 2048
const IMAGE_ATTACH_TARGET_BYTES = 6 * 1024 * 1024
const IMAGE_ATTACH_JPEG_QUALITY = 85

// 领取回执丢失时仍能取回同一批文件。窗口只收到目标会话，不广播本地路径。
let inbox: { authSessionId: string; sessionId: string; batches: { id: string; paths: string[] }[] } | null = null

export function clearPendingFeed() {
  inbox = null
}

export function registerFilesIpc({
  electron,
  ipcMain,
  authIdentity,
  isFeedSender,
  isFeedReceiver
}: FilesIpcDeps): void {
  const { dialog, getMainWindow } = electron

  function assertCurrent(sessionId: string | null) {
    if (authIdentity() !== sessionId) {
      throw new Error('文件操作账户已变化，请重新选择。')
    }
  }

  async function read(filePath: string, purpose: string) {
    const authSessionId = authIdentity()
    const result = await readUserSelectedFile(filePath, { authSessionId, maxBytes: DATA_URL_READ_MAX_BYTES, purpose })
    assertCurrent(authSessionId)

    return result
  }

  ipcMain.handle('spiritagent:readFileDataUrl', async (_event, filePath) => {
    const { data, resolvedPath } = await read(filePath, 'File preview')

    return dataUrlFromBuffer(data, mimeTypeForPath(resolvedPath))
  })

  ipcMain.handle('spiritagent:readImageForAttach', async (_event, filePath) => {
    const { data, resolvedPath } = await read(filePath, 'Image attach')
    let buffer: Buffer = data
    let mime = mimeTypeForPath(resolvedPath)

    // 解码失败（HEIC 等原生不支持的格式）时尺寸为 0，原样透传字节，交由供应商侧判定。
    const decoded = nativeImage.createFromBuffer(data)
    const { width, height } = decoded.getSize()

    if (width > 0 && height > 0) {
      const scale = Math.min(1, IMAGE_ATTACH_MAX_EDGE / Math.max(width, height))
      const oversized = scale < 1 || data.length > IMAGE_ATTACH_TARGET_BYTES

      if (oversized) {
        const resized =
          scale < 1
            ? decoded.resize(width >= height ? { width: IMAGE_ATTACH_MAX_EDGE } : { height: IMAGE_ATTACH_MAX_EDGE })
            : decoded

        const jpeg = resized.toJPEG(IMAGE_ATTACH_JPEG_QUALITY)

        // 仅在重编码确实变小时替换，避免把紧凑原图越压越大。
        if (jpeg.length > 0 && jpeg.length < data.length) {
          buffer = jpeg
          mime = 'image/jpeg'
        }
      }
    }

    return dataUrlFromBuffer(buffer, mime)
  })

  ipcMain.handle('spiritagent:selectPaths', async (_event, options) => {
    const properties: Array<'openDirectory' | 'openFile' | 'multiSelections'> = [
      options?.directories ? 'openDirectory' : 'openFile'
    ]

    if (options?.multiple) {
      properties.push('multiSelections')
    }

    const openOptions = { filters: options?.filters, properties, title: options?.title }

    const authSessionId = authIdentity()
    const mainWin = getMainWindow()

    const result = mainWin
      ? await dialog.showOpenDialog(mainWin, openOptions)
      : await dialog.showOpenDialog(openOptions)

    if (result.canceled) {
      return []
    }

    assertCurrent(authSessionId)
    registerUserSelectedPaths(result.filePaths, authSessionId)

    return result.filePaths
  })

  ipcMain.handle('spiritagent:registerUserSelectedPaths', (_event, paths, authSessionId) => {
    if (!authSessionId) {
      throw new Error('请先登录')
    }

    assertCurrent(authSessionId)
    registerUserSelectedPaths(paths, authSessionId)
  })

  ipcMain.handle('spiritagent:chat:set-pending-feed', (event, paths, authSessionId, sessionId) => {
    if (
      !isFeedSender(event.sender) ||
      !authSessionId ||
      !isResourceId(sessionId) ||
      !Array.isArray(paths) ||
      !paths.length
    ) {
      throw new Error('文件投喂请求无效。')
    }

    assertCurrent(authSessionId)

    if (inbox && inbox.authSessionId !== authSessionId) {
      clearPendingFeed()
    }

    if (inbox && inbox.sessionId !== sessionId) {
      throw new Error('先前的文件还未交给原会话。')
    }

    const count = inbox?.batches.reduce((n, b) => n + b.paths.length, 0) ?? 0

    if (paths.length + count > MAX_SELECTED_PATHS) {
      throw new Error('待接收文件过多，请先打开主对话。')
    }

    for (const path of paths) {
      assertUserSelectedPath(path, 'Chat', authSessionId)
    }

    inbox ??= { authSessionId, sessionId, batches: [] }
    inbox.batches.push({ id: randomUUID(), paths })
    broadcastToRenderers('spiritagent:chat:pending-feed', sessionId)
  })

  ipcMain.handle('spiritagent:chat:take-pending-feed', (event, authSessionId, sessionId, received) => {
    if (!isFeedReceiver(event.sender) || !authSessionId || !isResourceId(sessionId)) {
      throw new Error('文件投喂请求无效。')
    }

    assertCurrent(authSessionId)

    if (!inbox || inbox.authSessionId !== authSessionId || inbox.sessionId !== sessionId) {
      return null
    }

    const { batches } = inbox

    if (received === batches[0]?.id) {
      batches.shift()
    }

    if (!batches.length) {
      clearPendingFeed()

      return null
    }

    return batches[0]
  })
}
