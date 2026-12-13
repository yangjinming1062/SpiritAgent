import { execSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'

const MAX_FILE_BYTES = 10 * 1024 * 1024
const FLUSH_THRESHOLD = 64 * 1024

function diagnosticText(chunk: unknown) {
  const text = String(chunk ?? '').trim()

  if (!/[:=]|Bearer/i.test(text)) {
    return text
  }

  return text
    .replace(/\bdata:[^,\s]{1,120};base64,[\w+/=]+/gi, '[media]')
    .replace(/\bBearer[ \t]+[^\s"',]+/gi, 'Bearer [redacted]')
    .replace(
      /([?&]t=|\b(?:sig|token|ticket|access_token|refresh_token|activation_code|api[_-]?key|password)["']?[ \t]*[:=][ \t]*["']?)[^&,\s"'}]+/gi,
      '$1[redacted]'
    )
}

function missing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') {
    throw error
  }
}

async function rotate(file: string, bytes: number) {
  const size = (await fs.stat(file).catch(missing))?.size ?? 0

  if (!size || size + bytes <= MAX_FILE_BYTES) {
    return
  }

  await fs.rename(`${file}.2`, `${file}.3`).catch(missing)
  await fs.rename(`${file}.1`, `${file}.2`).catch(missing)
  await fs.rename(file, `${file}.1`).catch(missing)
}

export function createDesktopLogger({ spiritagentHome, isPackaged }: { spiritagentHome: string; isPackaged: boolean }) {
  if (!isPackaged && process.platform === 'win32') {
    try {
      execSync('chcp 65001 >nul', { shell: 'cmd.exe', stdio: 'ignore', windowsHide: false, timeout: 1000 })
    } catch {
      process.emitWarning('Unable to set the Windows console encoding to UTF-8')
    }
  }

  const file = path.join(spiritagentHome, 'logs', 'desktop.log')
  const pending: { text: string; bytes: number }[] = []
  let timer: NodeJS.Timeout | undefined
  let writing: Promise<void> | undefined
  let dropped = 0

  async function drain() {
    try {
      while (pending.length) {
        const block = pending.shift()

        if (!block) {
          break
        }

        const skipped = dropped ? `[spiritagent] Omitted ${dropped} bytes beyond the rotation budget\n` : ''
        dropped = 0

        try {
          await fs.mkdir(path.dirname(file), { recursive: true })
          await rotate(file, block.bytes + skipped.length)
          await fs.appendFile(file, skipped + block.text, { mode: 0o600 })
        } catch (error) {
          process.emitWarning(`Desktop log write failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } finally {
      writing = undefined
    }
  }

  function flush(): Promise<void> {
    clearTimeout(timer)
    timer = undefined

    if (pending.length) {
      writing ??= drain()
    }

    return writing ?? Promise.resolve()
  }

  function rememberLog(chunk: unknown): void {
    const text = diagnosticText(chunk)

    if (!text) {
      return
    }

    if (!isPackaged) {
      process.stdout.write(`${process.stdout.isTTY ? '\x1b[2m[spiritagent]\x1b[0m' : '[spiritagent]'} ${text}\n`)
    }

    let line = `[spiritagent] ${text.replace(/\r?\n/g, '\n[spiritagent] ')}\n`
    let bytes = Buffer.byteLength(line)

    if (bytes > MAX_FILE_BYTES) {
      line = `[spiritagent] Oversized log entry (${bytes} bytes)\n`
      bytes = line.length
    }

    let block = pending.at(-1)

    if (!block || block.bytes + bytes > MAX_FILE_BYTES) {
      block = { text: '', bytes: 0 }
      pending.push(block)

      // 写盘拥塞时仅保留轮换文件可容纳的最近四批，并报告省略量。
      if (pending.length > 4) {
        dropped += pending.shift()?.bytes ?? 0
      }
    }

    block.text += line
    block.bytes += bytes

    if (writing) {
      return
    }

    if (block.bytes >= FLUSH_THRESHOLD) {
      void flush()
    } else {
      timer ??= setTimeout(() => void flush(), 120)
    }
  }

  return { flush, rememberLog }
}
