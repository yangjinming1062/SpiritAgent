import type { BrowserWindow, dialog, Menu, session, WebContents } from 'electron'

import { errorMessage } from '@runtime'

import { rendererDocuments } from '../shared/ipc'
import { getCurrentLanguage } from '../shared/lib/client-language'
import { extensionForMimeType } from '../shared/mime'

import type { ZoomPersistence } from './zoom-persistence'

const DEFAULT_RENDERER_RELOAD_WINDOW_MS = 60_000
const DEFAULT_RENDERER_RELOAD_MAX = 3

interface WindowHandlersOptions {
  clipboard: { writeText: (text: string) => void }
  cspPolicies: { dev: string; prod: string }
  rendererUrlFor: (role: 'main' | 'desktop' | 'sprite') => string
  isMac: boolean
  isPackaged: boolean
  menu: typeof Menu
  openExternalUrl: (url: string) => boolean
  rememberLog: (chunk: string) => void
  session: typeof session
  zoomPersistence: ZoomPersistence
  dialog: Pick<typeof dialog, 'showErrorBox'>
}

export function createWindowHandlers({
  clipboard,
  cspPolicies,
  rendererUrlFor,
  isMac,
  isPackaged,
  menu,
  openExternalUrl,
  rememberLog,
  session,
  zoomPersistence,
  dialog
}: WindowHandlersOptions) {
  let rendererReloadTimes: number[] = []

  function appDocument(contents: WebContents | null, url?: string) {
    if (!contents || contents.isDestroyed() || !url) {
      return false
    }

    const target = URL.parse(url)

    if (!target) {
      return false
    }

    target.hash = ''
    target.search = ''

    return target.href === rendererDocuments.get(contents)
  }

  function imageFailure(english: boolean) {
    dialog.showErrorBox(
      english ? 'Image unavailable' : '图片不可用',
      english ? 'Reload the image and try again.' : '请重新加载图片后重试。'
    )
  }

  function toggleDevTools(targetWin: BrowserWindow): void {
    const { webContents } = targetWin

    if (webContents.isDevToolsOpened()) {
      webContents.closeDevTools()
    } else {
      webContents.openDevTools({ mode: 'detach' })
    }
  }

  function installDevToolsShortcut(targetWin: BrowserWindow): void {
    targetWin.webContents.on('before-input-event', (event, input) => {
      const key = input.key.toLowerCase()

      const isInspectShortcut =
        input.key === 'F12' ||
        (isMac && input.meta && input.alt && key === 'i') ||
        (!isMac && input.control && input.shift && key === 'i')

      if (input.type !== 'keyDown' || input.isAutoRepeat || !isInspectShortcut) {
        return
      }

      event.preventDefault()
      toggleDevTools(targetWin)
    })
  }

  function installZoomShortcuts(targetWin: BrowserWindow): void {
    targetWin.webContents.on('before-input-event', (event, input) => {
      const mod = isMac ? input.meta : input.control

      if (input.type !== 'keyDown' || !mod || input.alt || (input.shift && input.key !== '+')) {
        return
      }

      const key = input.key

      if (key === '0') {
        event.preventDefault()
        zoomPersistence.setAndPersistZoomLevel(targetWin, 0)
      } else if (key === '=' || key === '+') {
        event.preventDefault()
        zoomPersistence.stepZoomLevel(targetWin, 1)
      } else if (key === '-') {
        event.preventDefault()
        zoomPersistence.stepZoomLevel(targetWin, -1)
      }
    })
  }

  function installContextMenu(targetWin: BrowserWindow): void {
    targetWin.webContents.on('context-menu', (_event, params) => {
      const { editFlags, isEditable, linkURL, misspelledWord, srcURL, hasImageContents, x, y } = params
      const hasSelection = Boolean(params.selectionText?.trim())
      const suggestions = params.dictionarySuggestions.slice(0, 5)
      const english = getCurrentLanguage() === 'en'
      const groups: Electron.MenuItemConstructorOptions[][] = []
      const wc = targetWin.webContents

      if (srcURL && (params.mediaType === 'image' || srcURL.startsWith('data:image/') || hasImageContents)) {
        const external = /^(?:https?|file):/i.test(srcURL)
        groups.push([
          { enabled: external, label: english ? 'Open Image' : '打开图片', click: () => openExternalUrl(srcURL) },
          { enabled: hasImageContents, label: english ? 'Copy Image' : '复制图片', click: () => wc.copyImageAt(x, y) },
          { label: english ? 'Copy Image Address' : '复制图片地址', click: () => clipboard.writeText(srcURL) },
          {
            enabled: hasImageContents,
            label: english ? 'Save Image As...' : '图片另存为…',
            click: () => {
              try {
                wc.downloadURL(srcURL)
              } catch (error) {
                rememberLog(`Save image failed: ${errorMessage(error)}`)
                imageFailure(english)
              }
            }
          }
        ])
      }

      if (linkURL) {
        groups.push([
          { label: english ? 'Open Link' : '打开链接', click: () => openExternalUrl(linkURL) },
          { label: english ? 'Copy Link' : '复制链接地址', click: () => clipboard.writeText(linkURL) }
        ])
      }

      if (isEditable && misspelledWord && suggestions.length > 0) {
        groups.push([
          ...suggestions.map(suggestion => ({
            label: suggestion,
            click: () => targetWin.webContents.replaceMisspelling(suggestion)
          })),
          { type: 'separator' },
          {
            label: english ? 'Add to dictionary' : '添加到词典',
            click: () => targetWin.webContents.session.addWordToSpellCheckerDictionary(misspelledWord)
          }
        ])
      }

      if (isEditable) {
        groups.push([
          { enabled: editFlags.canCut, role: 'cut' },
          { enabled: editFlags.canCopy, role: 'copy' },
          { enabled: editFlags.canPaste, role: 'paste' },
          { type: 'separator' },
          { enabled: editFlags.canSelectAll, role: 'selectAll' }
        ])
      } else if (hasSelection) {
        groups.push([{ enabled: editFlags.canCopy, role: 'copy' }])
      }

      const template = groups.flatMap((group, index) => (index ? [{ type: 'separator' as const }, ...group] : group))

      // 没有任何适用项时不弹菜单
      if (!template.length) {
        return
      }

      menu.buildFromTemplate(template).popup({ window: targetWin })
    })
  }

  function installSurfaceWindowHandlers(win: BrowserWindow, role: 'main' | 'desktop' = 'main'): void {
    installStandardWindowHandlers(win, role)
    installZoomShortcuts(win)
    installContextMenu(win)
  }

  function installSessionHandlers() {
    const current = session.defaultSession
    current.setPermissionRequestHandler((wc, permission, callback, details) => {
      const types = 'mediaTypes' in details ? details.mediaTypes : undefined
      callback(
        permission === 'media' &&
          details.isMainFrame &&
          appDocument(wc, details.requestingUrl) &&
          types?.length === 1 &&
          types[0] === 'audio'
      )
    })
    current.setPermissionCheckHandler(
      (wc, permission, _origin, details) =>
        permission === 'media' &&
        details.isMainFrame &&
        details.mediaType === 'audio' &&
        appDocument(wc, details.requestingUrl)
    )

    // blob: 只在产生图片的窗口有效，由 Chromium 按原始字节另存。
    current.on('will-download', (_event, item, wc) => {
      if (!wc || !rendererDocuments.has(wc) || !item.getMimeType().startsWith('image/')) {
        return
      }

      const english = getCurrentLanguage() === 'en'
      const source = item.getURL()

      const defaultPath = /^(?:blob|data):/.test(source)
        ? `image${extensionForMimeType(item.getMimeType()) || '.png'}`
        : item.getFilename()

      item.setSaveDialogOptions({ title: english ? 'Save Image' : '图片另存为', defaultPath })
      item.once('done', (_event, state) => {
        if (state === 'interrupted' && !wc.isDestroyed()) {
          imageFailure(english)
        }
      })
    })
  }

  function installContentSecurityPolicy(): void {
    const policy = isPackaged ? cspPolicies.prod : cspPolicies.dev

    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [policy]
        }
      })
    })
  }

  function installStandardWindowHandlers(win: BrowserWindow, role: 'sprite' | 'main' | 'desktop' = 'sprite'): void {
    rendererDocuments.set(win.webContents, rendererUrlFor(role))
    installDevToolsShortcut(win)

    win.webContents.setWindowOpenHandler(details => {
      openExternalUrl(details.url)

      return { action: 'deny' }
    })

    win.webContents.on('will-navigate', event => {
      if (!appDocument(win.webContents, event.url)) {
        event.preventDefault()

        if (/^(?:https?|mailto):/i.test(event.url)) {
          openExternalUrl(event.url)
        }
      }
    })
    win.webContents.on('will-redirect', event => {
      if (!appDocument(win.webContents, event.url)) {
        event.preventDefault()
      }
    })

    win.webContents.on('render-process-gone', (_event, details) => {
      rememberLog(`[renderer] render-process-gone reason=${details?.reason} exitCode=${details?.exitCode}`)

      // 桌面崩溃由宿主恢复，不能单独刷新页面。
      if (role === 'desktop') {
        return
      }

      if (details?.reason === 'crashed' || details?.reason === 'oom') {
        const now = Date.now()

        rendererReloadTimes = rendererReloadTimes.filter(t => now - t < DEFAULT_RENDERER_RELOAD_WINDOW_MS)

        if (rendererReloadTimes.length >= DEFAULT_RENDERER_RELOAD_MAX) {
          rememberLog(
            `[renderer] suppressing reload: ${rendererReloadTimes.length} crashes within ${DEFAULT_RENDERER_RELOAD_WINDOW_MS}ms (likely a crash loop)`
          )

          return
        }

        rendererReloadTimes.push(now)

        setImmediate(() => {
          if (!win || win.isDestroyed()) {
            return
          }

          try {
            win.webContents.reload()
          } catch (err: unknown) {
            const message = errorMessage(err)

            rememberLog(`[renderer] reload after crash failed: ${message}`)
          }
        })
      }
    })

    win.webContents.on('unresponsive', () => rememberLog('[renderer] webContents became unresponsive'))

    win.webContents.on('console-message', event => {
      if (event.level !== 'error') {
        return
      }

      rememberLog(`[renderer console] ${event.message} (${event.sourceId}:${event.lineNumber})`)
    })
  }

  function configureSpellChecker(app: { getLocale?: () => string | null }): void {
    try {
      const available = session.defaultSession.availableSpellCheckerLanguages || []
      const locale = app.getLocale?.() || 'en-US'
      const candidates = [locale, locale.split('-')[0], 'en-US', 'en']
      const chosen = candidates.find(lang => available.includes(lang)) || 'en-US'

      session.defaultSession.setSpellCheckerLanguages([chosen])
    } catch (error: unknown) {
      const message = errorMessage(error)

      rememberLog(`Spellchecker setup failed: ${message}`)
    }
  }

  return {
    configureSpellChecker,
    installContentSecurityPolicy,
    installSessionHandlers,
    installStandardWindowHandlers,
    installSurfaceWindowHandlers
  }
}
