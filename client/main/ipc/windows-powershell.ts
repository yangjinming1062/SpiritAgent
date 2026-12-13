import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'

import log from 'electron-log/main'

const execFileAsync = promisify(execFile)

export async function readWindowsJson(script: string, input?: unknown): Promise<unknown> {
  const command =
    String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
` + script

  const powershell = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )

  const execution = execFileAsync(
    powershell,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 15_000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' }
  )

  // 批量长路径走 stdin，避免超过 Windows 命令行长度上限。
  let writeError: Error | undefined

  if (input !== undefined) {
    const pipe = execution.child.stdin

    if (pipe) {
      pipe.on('error', error => {
        writeError = error
      })
      pipe.end(Buffer.from(JSON.stringify(input)).toString('base64'))
    } else {
      writeError = new Error('Windows 查询输入通道不可用。')
    }
  }

  const { stdout, stderr } = await execution

  if (writeError) {
    throw writeError
  }

  if (stderr.trim()) {
    log.warn('[Dock] Windows query:', stderr.trim())
  }

  return JSON.parse(stdout.replace(/^\uFEFF/, ''))
}
