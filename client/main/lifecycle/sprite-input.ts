import { type BrowserWindow, screen } from 'electron'

import { IPC } from '@ipc/contracts'
import { errorMessage } from '@runtime'

import { sendToWindow, setWindowIgnoreMouseEvents } from '../shared/utils'

interface SpriteInputOptions {
  forward: boolean
  log: (message: string) => void
  notify: boolean
}

// 光标换算成窗口内容坐标；窗口不可用或读取失败时返回 null，调用方只保留穿透。
function spritePointer(win: BrowserWindow, log: (message: string) => void): null | { x: number; y: number } {
  try {
    const cursor = screen.getCursorScreenPoint()
    const bounds = win.getContentBounds()
    // 渲染层的 clientX/clientY 是页面缩放后的 CSS 像素，DIP 差值要按缩放因子换算。
    const zoom = win.webContents.getZoomFactor()
    const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1

    return { x: (cursor.x - bounds.x) / scale, y: (cursor.y - bounds.y) / scale }
  } catch (error) {
    log(`[sprite] reading cursor failed: ${errorMessage(error)}`)

    return null
  }
}

/** 精灵窗默认穿透：显隐、崩溃或挂起后都由主进程复位；焦点变化只交回真实指针，由渲染层决定是否重新捕获。 */
export function resetSpriteInput(win: BrowserWindow | null | undefined, options: SpriteInputOptions): void {
  if (!win || win.isDestroyed()) {
    return
  }

  setWindowIgnoreMouseEvents(win, { ignore: true, forward: options.forward })

  if (!options.notify) {
    return
  }

  const point = spritePointer(win, options.log)

  if (point) {
    sendToWindow(win, IPC.event.spriteInputSync, { ...point, reset: true })
  }
}

/** 把当前光标交给渲染层重判，不改写已确定的穿透状态。 */
export function sampleSpritePointer(win: BrowserWindow | null | undefined, log: (message: string) => void): void {
  if (!win || win.isDestroyed()) {
    return
  }

  const point = spritePointer(win, log)

  if (point) {
    sendToWindow(win, IPC.event.spriteInputSync, { ...point, reset: false })
  }
}
