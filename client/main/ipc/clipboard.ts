import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import type { BrowserWindow, Clipboard, Dialog, NativeImage } from 'electron'

import { DATA_URL_READ_MAX_BYTES, readUserSelectedFile } from '../security/hardening'
import type { MainIpc } from '../shared/ipc'
import { extensionForMimeType, mimeTypeForPath, parseDataUrl } from '../shared/mime'

interface ClipboardIpcDeps {
  authIdentity: () => string | null
  electron: {
    clipboard: Clipboard
    dialog: Dialog
    getMainWindow: () => BrowserWindow | null
    nativeImage: { createFromBuffer: (buffer: Buffer) => NativeImage }
  }
  ipcMain: MainIpc
}

async function readImage(url: unknown, authSessionId: string | null) {
  if (typeof url === 'string') {
    if (url.startsWith('data:')) {
      const image = parseDataUrl(url)

      if (image.mime.startsWith('image/')) {
        return { ...image, name: 'reference' }
      }
    } else if (url.startsWith('file:')) {
      const { data, resolvedPath } = await readUserSelectedFile(fileURLToPath(url), {
        authSessionId,
        purpose: 'Image',
        maxBytes: DATA_URL_READ_MAX_BYTES
      })

      const mime = mimeTypeForPath(resolvedPath)

      if (mime.startsWith('image/') && data.length) {
        return { data, mime, name: path.basename(resolvedPath) }
      }
    }
  }

  throw new Error('Invalid image source')
}

function suggestedName(name: string, mime: string) {
  const safe = name.replace(/[\\/:*?"<>|\p{Cc}]/gu, '_').trim() || 'image'
  const suffix = extensionForMimeType(mime)
  const stem = mimeTypeForPath(safe) === mime ? path.parse(safe).name : safe
  const short = Buffer.byteLength(stem) > 230 ? Array.from(stem).slice(0, 56).join('') : stem

  return `${short}${suffix || '.png'}`
}

export function registerClipboardIpc({ electron, ipcMain, authIdentity }: ClipboardIpcDeps) {
  const { clipboard, dialog, getMainWindow, nativeImage } = electron

  async function image(url?: string) {
    const session = authIdentity()
    const result = await readImage(url, session)

    if (session !== authIdentity()) {
      throw new Error('Image session changed')
    }

    return result
  }

  ipcMain.handle('spiritagent:writeClipboard', (_event, text: unknown) => {
    if (typeof text !== 'string') {
      throw new Error('Expected clipboard text')
    }

    clipboard.writeText(text)

    return true
  })

  ipcMain.handle('spiritagent:copyImage', async (_event, payload?: { url?: string }) => {
    const { data, mime } = await image(payload?.url)
    const decoded = nativeImage.createFromBuffer(data)

    if (decoded.isEmpty()) {
      throw new Error(`Could not read image (${mime})`)
    }

    clipboard.writeImage(decoded)

    return true
  })

  ipcMain.handle('spiritagent:saveImage', async (_event, payload?: { url?: string; defaultName?: string }) => {
    const session = authIdentity()
    const { data, mime, name } = await image(payload?.url)
    const options = { title: 'Save Image', defaultPath: suggestedName(payload?.defaultName || name, mime) }
    const parent = getMainWindow()
    const result = await (parent ? dialog.showSaveDialog(parent, options) : dialog.showSaveDialog(options))

    if (result.canceled || !result.filePath) {
      return false
    }

    if (session !== authIdentity()) {
      throw new Error('Image session changed')
    }

    await fs.writeFile(result.filePath, data)

    return true
  })
}
