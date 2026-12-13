import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { BrowserWindow, type WebContents } from 'electron'

import type { IpcEventChannel, IpcEventContract } from '@ipc/contracts'

import { isRecord } from '../../../shared/is-record'

import { rendererDocuments } from './ipc'

export function fileExists(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile()
  } catch {
    return false
  }
}

export function sendToWindow<C extends IpcEventChannel>(
  mainWindow: BrowserWindow | null | undefined,
  channel: C,
  ...payload: IpcEventContract[C]
): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return
  }

  sendToSender(mainWindow.webContents, channel, ...payload)
}

export function broadcastToRenderers<C extends IpcEventChannel>(channel: C, ...payload: IpcEventContract[C]): void {
  broadcastExcept(undefined, channel, ...payload)
}

export function broadcastExcept<C extends IpcEventChannel>(
  skip: ReadonlySet<number> | undefined,
  channel: C,
  ...payload: IpcEventContract[C]
): void {
  let failure: unknown

  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (!win.isDestroyed() && rendererDocuments.has(win.webContents) && !skip?.has(win.webContents.id)) {
        sendToSender(win.webContents, channel, ...payload)
      }
    } catch (error) {
      if (!win.isDestroyed()) {
        failure ??= error
      }
    }
  }

  // 先送达其他窗口，再交由发布方决定是否重放。
  if (failure) {
    throw failure
  }
}

export function sendToSender<C extends IpcEventChannel>(
  sender: WebContents | null | undefined,
  channel: C,
  ...payload: IpcEventContract[C]
): void {
  if (!sender || sender.isDestroyed()) {
    return
  }

  sender.send(channel, ...payload)
}

// 只在数据仍属当前账户和版本时发布临时文件。
export async function atomicWriteFile(
  targetPath: string,
  content: Iterable<Uint8Array> | string | Uint8Array,
  shouldCommit: () => boolean = () => true
): Promise<boolean> {
  await fs.promises.mkdir(path.dirname(targetPath), { recursive: true })
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`
  const file = await fs.promises.open(tmpPath, 'wx', 0o600)
  let committed = false

  try {
    try {
      await fs.promises.writeFile(file, content)
    } finally {
      await file.close()
    }

    if (shouldCommit()) {
      await fs.promises.rename(tmpPath, targetPath)
      committed = true
    }
  } finally {
    if (!committed) {
      await fs.promises.unlink(tmpPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') {
          console.warn('[storage] Could not remove temporary file:', error.code)
        }
      })
    }
  }

  return committed
}

export function isFiniteNumber(value: unknown): value is number {
  return Number.isFinite(value)
}

/** Runner 未连接、请求未发出。 */
export class RunnerNotConnectedError extends Error {}

/** disposition 由 Runner 的 error.data 给出，决定调用能否安全重试。 */
export class RunnerRpcError extends Error {
  readonly code: null | number
  readonly disposition: null | string

  constructor(message: string, code: null | number, disposition: null | string) {
    super(message)
    this.code = code
    this.disposition = disposition
  }
}

// 私有数据文件需区分首次运行、格式损坏和文件不可读，不能用空配置覆盖未知内容。
export function readLocalJson(file: string): unknown {
  let raw: string

  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined
    }

    throw error
  }

  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

export function preserveDamagedFile(file: string) {
  return fs.promises.copyFile(file, `${file}.${crypto.randomUUID()}.bak`, fs.constants.COPYFILE_EXCL)
}

// 可重建的窗口偏好读取失败时使用默认布局，账户与凭据另走 readLocalJson。
export function readWindowPreferences(file: string): Record<string, unknown> {
  try {
    const data = readLocalJson(file)

    if (data === undefined || isRecord(data)) {
      return data ?? {}
    }

    console.warn('[preferences] Invalid window settings:', path.basename(file))
  } catch (error) {
    console.warn('[preferences] Could not read window settings:', path.basename(file), error)
  }

  return {}
}

// 错误交给本次调用方，不阻塞后续任务。
export function createSerialQueue(): <T>(task: () => Promise<T> | T) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()

  return task => {
    const next = tail.then(task)
    tail = next.catch(() => {})

    return next
  }
}

// 同一偏好文件同时只有一次原子写。等待落盘期间只保留最后一次位置或缩放。
export function createPreferenceWriter(target: () => string) {
  const enqueue = createSerialQueue()
  let latest: string
  let queued: Promise<void> | undefined

  return (value: object) => {
    latest = JSON.stringify(value)
    queued ??= enqueue(async () => {
      queued = undefined
      await atomicWriteFile(target(), latest)
    })

    return queued
  }
}

// 精灵是无边框置顶浮层，hide 后必须从 Windows 任务栏摘掉，否则会多出一个按钮。
export function hideAndSkipTaskbar(win: BrowserWindow | null | undefined): void {
  if (!win || win.isDestroyed()) {
    return
  }

  win.hide()

  if (process.platform === 'win32') {
    win.setSkipTaskbar(true)
  }
}

// 穿透时仍需转发 mousemove，以便渲染层感知鼠标移出。
export function setWindowIgnoreMouseEvents(win: BrowserWindow, payload: unknown): void {
  if (
    !isRecord(payload) ||
    typeof payload.ignore !== 'boolean' ||
    (payload.forward !== undefined && typeof payload.forward !== 'boolean')
  ) {
    throw new Error('无效窗口鼠标捕获。')
  }

  win.setIgnoreMouseEvents(payload.ignore, { forward: payload.ignore && payload.forward !== false })
}

export function sameBounds(a: Electron.Rectangle, b: Electron.Rectangle): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

export function isWindowShown(win: BrowserWindow | null | undefined): boolean {
  return !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()
}
